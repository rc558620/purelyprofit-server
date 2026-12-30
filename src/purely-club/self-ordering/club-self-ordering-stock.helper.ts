// 自助下单库存校验口径：可用库存 = 物理库存 - 客存冻结 - 扫码点餐未接单预留
// 建单时只预检不占库存（未支付不入房账），支付成功落账时在同一事务内严格扣减。
import { ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { loadInventoryWriteContext } from '../../purely-profit/goods/inventory/inventory-stock.query';
import {
  CLUB_SELF_ORDERING_ERROR_CODE,
  clubSelfOrderingError,
} from './club-self-ordering.errors';

export interface SelfOrderStockLine {
  productId: string;
  productName: string;
  quantity: number;
}

/** 按商品 ID 合并数量（同商品不同规格共享 Product.stock） */
const mergeQuantitiesByProductId = (items: readonly SelfOrderStockLine[]) => {
  const map = new Map<
    number,
    { productId: number; productName: string; quantity: number }
  >();
  for (const item of items) {
    const productId = Number(item.productId);
    if (!Number.isInteger(productId) || productId <= 0) continue;
    const hit = map.get(productId);
    if (hit) {
      hit.quantity += item.quantity;
    } else {
      map.set(productId, {
        productId,
        productName: item.productName,
        quantity: item.quantity,
      });
    }
  }
  return [...map.values()];
};

/** 在事务内加 products 行锁预检可用库存；不足抛 409 业务码，由调用方整体回滚 */
export const assertSelfOrderStockAvailable = async (
  tx: Prisma.TransactionClient,
  storeId: number,
  items: readonly SelfOrderStockLine[],
): Promise<void> => {
  const merged = mergeQuantitiesByProductId(items);
  if (merged.length === 0) return;
  const context = await loadInventoryWriteContext(
    tx,
    storeId,
    merged.map((item) => item.productId),
    { lockRows: true },
  );

  for (const item of merged) {
    const product = context.products.get(item.productId);
    const frozenQty = context.frozenQty.get(item.productId) ?? 0;
    const reservedQty = context.reservedQty.get(item.productId) ?? 0;
    const available = product
      ? Math.max(0, product.stock - frozenQty - reservedQty)
      : 0;
    if (!product || available < item.quantity) {
      throw new ConflictException(
        clubSelfOrderingError(
          CLUB_SELF_ORDERING_ERROR_CODE.RULE_STOCK_INSUFFICIENT,
          product
            ? `商品【${product.name}】库存不足（当前可售 ${available} 件）`
            : `商品【${item.productName}】已下架或不存在`,
        ),
      );
    }
  }
};
