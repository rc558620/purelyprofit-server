// 录入订单库存预留服务：建单事务内对菜单商品与规格选项做预留（reservedQuantity increment），
// 与 C 端扫码点餐「两阶段库存预留」口径一致，接单时由状态机转扣减（实际库存/销量/共用商品库存）。
// 预留阶段绝不累计 salesCount，避免接单时二次累计。

import { ConflictException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { sumCustodyFrozenQty } from '../../../../shared/custody/custody-frozen-stock';
import type { ManualEntryPricedItem } from './manual-entry-pricing.service';

/** 预留前读取的菜单商品行（商品库库存以加锁后的实时读数为准，兼容仅带关联快照的事务替身） */
interface MenuProductReservationRow {
  id: number;
  name: string;
  stockMode: string;
  stockQuantity: number | null;
  reservedQuantity: number;
  version: number;
  productId: number | null;
  product?: { stock: number; deletedAt: Date | null } | null;
}

/**
 * 录入订单库存预留服务。
 *
 * 改为预留（reservedQuantity increment）而非直接扣减：
 * - 菜单商品：有限库存模式时校验可用库存 ≥ 数量，所有未售罄商品预留 reservedQuantity；
 * - 关联商品库（productId 非空）：以 products.stock 为准校验可用库存，同样预留 reservedQuantity，
 *   避免接单时才因商品库缺货无法履约；
 * - 规格选项：有独立库存时校验并预留；
 * - 销量 salesCount、有限库存实扣与商品库（products.stock）均在接单时由状态机统一处理；
 * - 拒单/超时由库存恢复服务按订单实际阶段释放预留或回补实扣。
 */
@Injectable()
export class ManualEntryStockService {
  /** 事务内校验并预留全部库存；任一步失败抛 ConflictException 由事务回滚。 */
  async reserveStock(
    tx: Prisma.TransactionClient,
    storeId: number,
    pricedItems: ManualEntryPricedItem[],
  ): Promise<void> {
    // 同商品多行合并数量；同规格选项跨行合并数量
    const productQuantities = new Map<number, number>();
    const specQuantities = new Map<number, number>();
    for (const item of pricedItems) {
      productQuantities.set(
        item.menuProductId,
        (productQuantities.get(item.menuProductId) ?? 0) + item.quantity,
      );
      for (const specOptionId of item.specOptionIds) {
        specQuantities.set(
          specOptionId,
          (specQuantities.get(specOptionId) ?? 0) + item.quantity,
        );
      }
    }

    // 先读出全部菜单商品并确定关联商品库 ID，再按 ID 升序一次性加行锁：
    // 与普通销售扣减（同样按 products.id 升序 FOR UPDATE）保持同一锁序，
    // 避免两个事务交叉锁商品行死锁，也保证校验用的是加锁后的最新商品库库存。
    const loadedProducts = new Map<
      number,
      { product: MenuProductReservationRow; quantity: number }
    >();
    for (const [menuProductId, quantity] of productQuantities) {
      const product = await tx.scanOrderingMenuProduct.findFirst({
        where: { id: menuProductId, storeId, deletedAt: null },
        select: {
          id: true,
          name: true,
          stockMode: true,
          stockQuantity: true,
          reservedQuantity: true,
          version: true,
          productId: true,
          product: { select: { stock: true, deletedAt: true } },
        },
      });
      if (!product) {
        throw new ConflictException('菜单商品不存在或已删除，请刷新菜单');
      }
      const existing = loadedProducts.get(product.id);
      if (existing) {
        existing.quantity += quantity;
      } else {
        loadedProducts.set(product.id, { product, quantity });
      }
    }

    const linkedProductIds = Array.from(
      new Set(
        Array.from(loadedProducts.values())
          .map(({ product }) => product.productId)
          .filter((id): id is number => id !== null),
      ),
    ).sort((left, right) => left - right);
    const lockedStock = await this.lockLinkedProductStocks(
      tx,
      storeId,
      linkedProductIds,
    );
    // 加锁后读取客存有效冻结量，关联商品库预留必须让出这部分库存
    const frozenMap = await sumCustodyFrozenQty(tx, storeId, linkedProductIds);

    for (const { product, quantity } of loadedProducts.values()) {
      await this.reserveMenuProductStock(tx, product, {
        quantity,
        lockedStock,
        frozenQty:
          product.productId != null
            ? (frozenMap.get(product.productId) ?? 0)
            : 0,
      });
    }
    for (const [specOptionId, quantity] of specQuantities) {
      await this.reserveSpecOptionStock(tx, specOptionId, quantity);
    }
  }

  /**
   * 锁定关联商品库行并返回加锁后的实时库存。
   *
   * products.stock 在接单前仍包含已预留部分，普通销售扣减也必须尊重
   * 菜单商品的 reservedQuantity；两侧都先锁 products 行才能串行化校验。
   */
  private async lockLinkedProductStocks(
    tx: Prisma.TransactionClient,
    storeId: number,
    productIds: number[],
  ): Promise<Map<number, number> | null> {
    if (productIds.length === 0) {
      return new Map();
    }
    // 兼容未实现 $queryRaw 的轻量事务替身：此时退化为使用菜单商品上的关联快照
    if (typeof tx.$queryRaw !== 'function') {
      return null;
    }
    const rows = await tx.$queryRaw<Array<{ id: number; stock: number }>>`
      SELECT "id", "stock"
      FROM "products"
      WHERE "store_id" = ${storeId}
        AND "deleted_at" IS NULL
        AND "id" IN (${Prisma.join(productIds)})
      ORDER BY "id"
      FOR UPDATE
    `;
    return new Map(rows.map((row) => [row.id, row.stock]));
  }

  /** 菜单商品库存预留：校验可用库存 → reservedQuantity 递增（不累计销量）。 */
  private async reserveMenuProductStock(
    tx: Prisma.TransactionClient,
    product: MenuProductReservationRow,
    options: {
      quantity: number;
      lockedStock: Map<number, number> | null;
      frozenQty: number;
    },
  ): Promise<void> {
    const { quantity, lockedStock, frozenQty } = options;
    if (product.stockMode === 'sold_out') {
      throw new ConflictException(`商品【${product.name}】已售罄`);
    }

    // 关联商品库时以加锁后的实时商品库库存为准（与 C 端点餐同口径），
    // 无论菜单自身库存模式为何都必须校验商品库可用量；商品已删除/不存在按无库存处理。
    const hasLinkedProduct = product.productId != null;
    const linkedBaseStock =
      lockedStock === null
        ? product.product && !product.product.deletedAt
          ? product.product.stock
          : 0
        : (lockedStock.get(product.productId as number) ?? 0);
    const baseStock = hasLinkedProduct
      ? linkedBaseStock
      : (product.stockQuantity ?? 0);
    const needsStockCheck =
      hasLinkedProduct ||
      (product.stockMode === 'finite' && product.stockQuantity !== null);
    if (needsStockCheck) {
      const available = baseStock - (product.reservedQuantity ?? 0) - frozenQty;
      if (available < quantity) {
        throw new ConflictException(`商品【${product.name}】库存不足`);
      }
    }

    // 乐观锁：version 条件更新，并发时要求刷新重试；仅占预留，销量留到接单累计
    const updated = await tx.scanOrderingMenuProduct.updateMany({
      where: { id: product.id, version: product.version },
      data: {
        reservedQuantity: { increment: quantity },
        version: { increment: 1 },
      },
    });
    if (updated.count === 0) {
      throw new ConflictException(
        `商品【${product.name}】库存已变化，请刷新后重试`,
      );
    }
  }

  /** 规格选项库存预留：有独立库存时校验并预留。 */
  private async reserveSpecOptionStock(
    tx: Prisma.TransactionClient,
    specOptionId: number,
    quantity: number,
  ): Promise<void> {
    const option = await tx.scanOrderingSpecOption.findUnique({
      where: { id: specOptionId },
      select: {
        id: true,
        name: true,
        stockQuantity: true,
        reservedQuantity: true,
        version: true,
      },
    });
    if (!option) {
      throw new ConflictException('规格选项不存在或已更新，请重新选择');
    }
    if (option.stockQuantity === null) return;

    const available = option.stockQuantity - (option.reservedQuantity ?? 0);
    if (available < quantity) {
      throw new ConflictException(`规格【${option.name}】库存不足`);
    }
    const updated = await tx.scanOrderingSpecOption.updateMany({
      where: { id: option.id, version: option.version },
      data: {
        reservedQuantity: { increment: quantity },
        version: { increment: 1 },
      },
    });
    if (updated.count === 0) {
      throw new ConflictException(
        `规格【${option.name}】库存已变化，请刷新后重试`,
      );
    }
  }
}
