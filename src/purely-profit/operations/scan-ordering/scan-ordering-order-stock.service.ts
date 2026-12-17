import { ConflictException, Injectable } from '@nestjs/common';
import { InventoryAdjustType, Prisma } from '@prisma/client';

/**
 * 扫码点餐接单库存扣减服务。
 *
 * 库存只在商家接单时扣减，取消/拒单时释放预留（见 ScanOrderingRefundStockRestoreService），
 * 出餐与退款不再重复操作库存。本服务由状态转换引擎在接单事务内调用。
 */
@Injectable()
export class ScanOrderingOrderStockService {
  /**
   * 事务内确认扣减预留库存（接单专用）：
   * - 菜单商品：reservedQuantity 扣减、stockQuantity 扣减、salesCount 累计；
   * - 关联共用商品（productId 非空）：此时才扣减 product.stock；
   * - 规格选项：reservedQuantity 转扣减、stockQuantity 扣减。
   * 历史订单（无预留记录）跳过扣减，避免重复扣库存。
   */
  async confirmDeductionInTransaction(
    tx: Prisma.TransactionClient,
    storeId: number,
    orderId: number,
  ): Promise<void> {
    const items = await tx.scanOrderItem.findMany({
      where: { orderId },
      select: {
        menuProductId: true,
        quantity: true,
        menuProduct: {
          select: { productId: true, stockMode: true },
        },
        specs: { select: { specOptionId: true } },
      },
    });

    // 共用商品信息与销售单号对整笔订单是同一份数据，提到循环外各取一次。
    // 原实现每个订单项都回查一次（N 次事务内往返，单事务连接上只能串行），
    // 明细越多持锁越长；这里固定降为 2 次，扣减条件与流水口径保持不变。
    const linkedProductIds = Array.from(
      new Set(
        items
          .map((item) => item.menuProduct.productId)
          .filter((id): id is number => id !== null),
      ),
    );
    // 锁顺序必须与建单预留一致：先按商品 ID 升序锁 products 行，再更新菜单商品，
    // 否则「建单锁商品行→更新菜单行」与「接单先更新菜单行→扣商品行」并发时可能死锁。
    await this.lockLinkedProductRows(tx, storeId, linkedProductIds);
    type LinkedProduct = { id: number; name: string; stock: number };
    const [products, saleOrder] = await Promise.all([
      linkedProductIds.length === 0
        ? Promise.resolve<LinkedProduct[]>([])
        : tx.product.findMany({
            where: { id: { in: linkedProductIds }, storeId, deletedAt: null },
            select: { id: true, name: true, stock: true },
          }),
      linkedProductIds.length === 0
        ? Promise.resolve(null)
        : tx.saleOrder.findFirst({
            where: { scanOrderId: orderId },
            select: { id: true },
          }),
    ]);
    const productById = new Map(
      products.map((product) => [product.id, product]),
    );
    const saleOrderId = saleOrder?.id ?? null;

    await Promise.all(
      items.map(async (item) => {
        // 菜单商品：仅当存在预留时才扣减（新订单），历史订单（reserved=0）跳过
        const menuUpdated = await tx.scanOrderingMenuProduct.updateMany({
          where: {
            id: item.menuProductId,
            storeId,
            reservedQuantity: { gte: item.quantity },
          },
          data: {
            reservedQuantity: { decrement: item.quantity },
            ...(item.menuProduct.stockMode === 'finite'
              ? { stockQuantity: { decrement: item.quantity } }
              : {}),
            salesCount: { increment: item.quantity },
            version: { increment: 1 },
          },
        });
        if (menuUpdated.count === 0) return;

        // 共用商品库存：仅在接单时扣减（Q1 决策），不足时阻止接单
        const productId = item.menuProduct.productId;
        if (productId !== null) {
          const productUpdated = await tx.product.updateMany({
            where: {
              id: productId,
              storeId,
              deletedAt: null,
              stock: { gte: item.quantity },
            },
            data: { stock: { decrement: item.quantity } },
          });
          if (productUpdated.count === 0) {
            throw new ConflictException('商品库存不足，无法接单');
          }

          // 销售扣减流水：与普通销售（recordInventorySaleDeduction）同构，
          // 挂上扫码订单对应的销售单号，供交班库存列回溯该笔销售后的库存
          const product = productById.get(productId);
          await tx.inventoryAdjustmentLog.create({
            data: {
              storeId,
              productId,
              purchaseOrderId: null,
              saleOrderId,
              operatorStaffId: null,
              productName: product?.name ?? '',
              beforeStock: product?.stock ?? 0,
              afterStock: (product?.stock ?? 0) - item.quantity,
              delta: -item.quantity,
              adjustType: InventoryAdjustType.sale,
              note: '扫码点餐接单扣减',
            },
          });
        }
      }),
    );

    await this.deductSpecReservedStock(tx, items);
  }

  /** 按商品 ID 升序锁定关联商品库行（与建单预留、普通销售扣减保持同一锁序） */
  private async lockLinkedProductRows(
    tx: Prisma.TransactionClient,
    storeId: number,
    productIds: number[],
  ): Promise<void> {
    if (productIds.length === 0) {
      return;
    }
    // 兼容未实现 $queryRaw 的轻量事务替身
    if (typeof tx.$queryRaw !== 'function') {
      return;
    }
    const sortedIds = [...productIds].sort((left, right) => left - right);
    await tx.$queryRaw`
      SELECT "id"
      FROM "products"
      WHERE "store_id" = ${storeId}
        AND "deleted_at" IS NULL
        AND "id" IN (${Prisma.join(sortedIds)})
      ORDER BY "id"
      FOR UPDATE
    `;
  }

  /** 规格预留转扣减（仅当存在预留时）：按规格选项聚合数量后一次性扣减。 */
  private async deductSpecReservedStock(
    tx: Prisma.TransactionClient,
    items: Array<{
      quantity: number;
      specs: Array<{ specOptionId: number }>;
    }>,
  ): Promise<void> {
    const specQuantities = new Map<number, number>();
    for (const item of items) {
      for (const spec of item.specs) {
        specQuantities.set(
          spec.specOptionId,
          (specQuantities.get(spec.specOptionId) ?? 0) + item.quantity,
        );
      }
    }
    await Promise.all(
      Array.from(specQuantities.entries()).map(
        async ([specOptionId, quantity]) => {
          await tx.scanOrderingSpecOption.updateMany({
            where: {
              id: specOptionId,
              reservedQuantity: { gte: quantity },
            },
            data: {
              reservedQuantity: { decrement: quantity },
              stockQuantity: { decrement: quantity },
              version: { increment: 1 },
            },
          });
        },
      ),
    );
  }
}
