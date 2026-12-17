import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { SalesRecordRefundService } from '../sales-record/sales-record-refund.service';
import { ScanOrderingSaleOrderBridgeService } from '../../../purely-club/scan-ordering/scan-ordering-sale-order-bridge.service';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';

/**
 * 扫码点餐退款库存与销售记录恢复服务。
 *
 * 普通支付退款（ScanOrderingOrderRefundHandlingService）与营销余额退款
 * （ScanOrderingOrderRefundBalanceService）共用同一套库存归还与销售冲销逻辑，
 * 由本服务统一收敛，避免两个退款服务各自维护一份重复实现。
 */
@Injectable()
export class ScanOrderingRefundStockRestoreService {
  constructor(
    private readonly salesRecordRefundService: SalesRecordRefundService,
    private readonly saleOrderBridgeService: ScanOrderingSaleOrderBridgeService,
  ) {}

  /**
   * 退款/拒单时按订单实际阶段释放库存：
   * - 未接单（acceptedAt/servedAt/completedAt 均为空）：仅释放本单预留量
   *   （reservedQuantity 递减），不触碰实际库存/销量/共用商品库存；
   * - 已接单（接单时已把预留转为实扣）：恢复本单已扣减的菜单商品库存、销量、
   *   共用 Product.stock 与规格库存，绝不再走预留释放路径（避免误释放别单预留）。
   */
  async restoreReservedStock(
    tx: Prisma.TransactionClient,
    orderId: number,
  ): Promise<void> {
    const order = await tx.scanOrders.findUniqueOrThrow({
      where: { id: orderId },
      select: {
        storeId: true,
        acceptedAt: true,
        servedAt: true,
        completedAt: true,
      },
    });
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
    const wasAccepted = Boolean(
      order.acceptedAt || order.servedAt || order.completedAt,
    );
    // 已接单恢复实扣时与建单预留/接单保持「先锁商品行→再更新菜单行」的锁序，
    // 避免超时关单恢复库存与新订单建单预留并发死锁。
    if (wasAccepted) {
      const linkedProductIds = Array.from(
        new Set(
          items
            .map((item) => item.menuProduct.productId)
            .filter((id): id is number => id !== null),
        ),
      );
      await this.lockLinkedProductRows(tx, order.storeId, linkedProductIds);
    }
    await Promise.all(
      items.map((item) =>
        wasAccepted
          ? this.restoreDeductedMenuProduct(tx, order.storeId, item)
          : this.releaseReservedMenuProduct(tx, order.storeId, item),
      ),
    );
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
      Array.from(specQuantities.entries()).map(([id, quantity]) =>
        wasAccepted
          ? this.restoreDeductedSpecOption(tx, id, quantity)
          : this.releaseReservedSpecOption(tx, id, quantity),
      ),
    );
  }

  /** 按商品 ID 升序锁定关联商品库行（与建单预留/接单保持同一锁序） */
  private async lockLinkedProductRows(
    tx: Prisma.TransactionClient,
    storeId: number,
    productIds: number[],
  ): Promise<void> {
    if (productIds.length === 0) {
      return;
    }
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

  /** 未接单：仅释放本单预留（菜单商品） */
  private async releaseReservedMenuProduct(
    tx: Prisma.TransactionClient,
    storeId: number,
    item: {
      menuProductId: number;
      quantity: number;
    },
  ): Promise<void> {
    await tx.scanOrderingMenuProduct.updateMany({
      where: {
        id: item.menuProductId,
        storeId,
        reservedQuantity: { gte: item.quantity },
      },
      data: {
        reservedQuantity: { decrement: item.quantity },
        version: { increment: 1 },
      },
    });
  }

  /** 已接单：恢复接单时实扣的菜单商品库存、销量与共用商品库存 */
  private async restoreDeductedMenuProduct(
    tx: Prisma.TransactionClient,
    storeId: number,
    item: {
      menuProductId: number;
      quantity: number;
      menuProduct: { productId: number | null; stockMode: string };
    },
  ): Promise<void> {
    const finite = item.menuProduct.stockMode === 'finite';
    await tx.scanOrderingMenuProduct.updateMany({
      where: { id: item.menuProductId, storeId },
      data: {
        ...(finite ? { stockQuantity: { increment: item.quantity } } : {}),
        salesCount: { decrement: item.quantity },
        version: { increment: 1 },
      },
    });
    if (item.menuProduct.productId !== null) {
      await tx.product.updateMany({
        where: {
          id: item.menuProduct.productId,
          storeId,
          deletedAt: null,
        },
        data: { stock: { increment: item.quantity } },
      });
    }
  }

  /** 未接单：仅释放本单规格预留 */
  private async releaseReservedSpecOption(
    tx: Prisma.TransactionClient,
    specOptionId: number,
    quantity: number,
  ): Promise<void> {
    await tx.scanOrderingSpecOption.updateMany({
      where: { id: specOptionId, reservedQuantity: { gte: quantity } },
      data: {
        reservedQuantity: { decrement: quantity },
        version: { increment: 1 },
      },
    });
  }

  /** 已接单：恢复接单时实扣的规格库存 */
  private async restoreDeductedSpecOption(
    tx: Prisma.TransactionClient,
    specOptionId: number,
    quantity: number,
  ): Promise<void> {
    await tx.scanOrderingSpecOption.updateMany({
      where: { id: specOptionId, stockQuantity: { not: null } },
      data: {
        stockQuantity: { increment: quantity },
        version: { increment: 1 },
      },
    });
  }

  /** 退款时冲销标准销售单（销售退款记录与财务流水）。
   * 若 SaleOrder 尚未创建（订单在出餐前被拒绝），先创建再退款。
   * operator：拒绝操作的商家账号，用于销售单记录操作员。 */
  async refundSaleOrder(
    tx: Prisma.TransactionClient,
    orderId: number,
    operator: AuthenticatedUser | null = null,
  ): Promise<void> {
    const saleOrder = await tx.saleOrder.findUnique({
      where: { scanOrderId: orderId },
      select: { id: true },
    });
    if (saleOrder) {
      await this.salesRecordRefundService.refundInTransaction(tx, {
        saleOrderId: saleOrder.id,
        refundedAt: new Date(),
      });
      return;
    }
    // 无 SaleOrder：订单出餐前被拒绝 —— 先创建销售记录再退款
    const order = await tx.scanOrders.findUnique({
      where: { id: orderId },
      select: {
        manualEntry: true,
        manualEntryMetadata: true,
        paymentAttempts: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: { paymentChannel: true },
        },
      },
    });
    // 手工单：从 manualEntryMetadata 读取真实支付方式（cash/wechat/alipay/card/platform）
    // 扫码单：从 paymentAttempts 读取支付渠道；无渠道时回退 other
    const paymentMethod = order?.manualEntry
      ? (((order.manualEntryMetadata as Record<string, unknown> | null)
          ?.paymentMethod as string) ?? 'other')
      : order?.paymentAttempts[0]?.paymentChannel === 'wechat'
        ? 'wechat'
        : 'other';
    await this.saleOrderBridgeService.createForPaidOrder(
      tx,
      orderId,
      paymentMethod,
      operator ?? undefined,
    );
    const created = await tx.saleOrder.findUnique({
      where: { scanOrderId: orderId },
      select: { id: true },
    });
    if (!created) return; // 安全兜底（不应发生）
    await this.salesRecordRefundService.refundInTransaction(tx, {
      saleOrderId: created.id,
      refundedAt: new Date(),
    });
  }
}
