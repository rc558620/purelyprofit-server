// 客存核销事务体：条件扣减 + 事务内回读收口 + 落取出流水（冻结口径同步扣减物理库存并记物理库存台账）
import { ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { writeCustodyPickupStockLog } from '../../../shared/custody/custody-frozen-log';
import type { CustodyStatusValue } from './custody.domain';

/** 事务内扣减所需的存单快照（事务外已校验可取出） */
export interface PickupExecutionOrder {
  id: number;
  stockMode: string;
  productId: number | null;
  orderNo: string;
  productName: string;
  unit: string;
}

export interface ExecuteCustodyPickupParams {
  order: PickupExecutionOrder;
  storeId: number;
  qty: number;
  operatorStaffId: number | null;
  operatorName: string | null;
  relatedOrderId: number | null;
  idempotencyKey: string | null;
  now: Date;
}

/** 事务提交后的真实状态：并发核销下余量与状态只以事务内回读为准 */
export interface CustodyPickupExecutionResult {
  remainingQty: number;
  status: CustodyStatusValue;
}

interface FrozenProductLockRow {
  id: number;
  stock: number;
}

interface DeductFrozenStockContext {
  productId: number;
  storeId: number;
  stockBefore: number | null;
  qty: number;
  operatorStaffId: number | null;
  order: PickupExecutionOrder;
}

/**
 * 先按全局锁序锁 products 行并读出加锁后的实时物理库存（products → custody_orders），
 * 与冻结校验、普通销售扣减、扫码预留的锁顺序保持一致，避免交叉锁死锁。
 */
const lockFrozenProductStock = async (
  tx: Prisma.TransactionClient,
  productId: number,
  storeId: number,
): Promise<number | null> => {
  if (typeof tx.$queryRaw === 'function') {
    const rows = await tx.$queryRaw<FrozenProductLockRow[]>`
      SELECT "id", "stock"
      FROM "products"
      WHERE "id" = ${productId}
        AND "store_id" = ${storeId}
        AND "deleted_at" IS NULL
      FOR UPDATE
    `;
    return rows[0]?.stock ?? null;
  }
  const product = await tx.product.findFirst({
    where: { id: productId, storeId, deletedAt: null },
    select: { stock: true },
  });
  return product?.stock ?? null;
};

/**
 * 冻结口径取出实物：客户把寄存的实物带走了，物理库存必须扣减 qty，同时冻结占用释放 qty，
 * 因此可用库存（stock − 在存冻结量）净变化为 0（作废退架才是物理库存不动、释放冻结）。
 *
 * 兼容历史脏数据（冻结剩余量 > 物理库存）：物理库存扣减下限截断为 0，不撞 chk_products_stock_gte_0，
 * 也不阻断客户取走商品；台账按真实扣减量记 before → after 并在 note 注明差额。
 */
const deductFrozenPhysicalStock = async (
  tx: Prisma.TransactionClient,
  ctx: DeductFrozenStockContext,
): Promise<void> => {
  const { productId, storeId, stockBefore, qty, operatorStaffId, order } = ctx;
  if (stockBefore === null) {
    // 商品已软删：不再更新软删商品行，也不写指向软删行的盘点流水
    return;
  }
  const actualDecrement = Math.max(0, Math.min(stockBefore, qty));
  if (actualDecrement > 0) {
    await tx.product.updateMany({
      where: { id: productId, storeId },
      data: { stock: { decrement: actualDecrement } },
    });
  }
  const note =
    actualDecrement === qty
      ? `客存取出实物 ${qty}${order.unit}（存单 ${order.orderNo}，冻结占用同步释放）`
      : `客存取出实物 ${qty}${order.unit}（存单 ${order.orderNo}，原物理库存仅 ${stockBefore}${order.unit}，已扣至 ${stockBefore - actualDecrement} 并释放本次占用）`;
  await writeCustodyPickupStockLog(tx, {
    storeId,
    productId,
    productName: order.productName,
    operatorStaffId,
    orderNo: order.orderNo,
    beforeStock: stockBefore,
    afterStock: stockBefore - actualDecrement,
    note,
  });
};

/**
 * 取出事务体：条件扣减、状态收口、取出流水与库存台账必须同一事务。
 *
 * 事务内必须回读扣减后的真实状态：并发核销时两笔请求都可能带着同一份旧余量进来，
 * 条件扣减只保证「不超扣」，状态若继续用旧余量计算，会出现
 * 「数据库已 0、接口仍报旧值、存单一直停在在存」的错误终态。
 */
export const executeCustodyPickupInTransaction = async (
  tx: Prisma.TransactionClient,
  params: ExecuteCustodyPickupParams,
): Promise<CustodyPickupExecutionResult> => {
  const {
    order,
    storeId,
    qty,
    operatorStaffId,
    operatorName,
    relatedOrderId,
    idempotencyKey,
    now,
  } = params;

  const frozenProductId = order.stockMode === 'frozen' ? order.productId : null;
  const stockBefore =
    frozenProductId !== null
      ? await lockFrozenProductStock(tx, frozenProductId, storeId)
      : null;

  // 条件扣减：并发核销与有效期边界由数据库行数裁决（事务外 isPickable 只是预检）
  const result = await tx.custodyOrder.updateMany({
    where: {
      id: order.id,
      storeId,
      deletedAt: null,
      status: 'stored',
      remainingQty: { gte: qty },
      OR: [{ expireAt: null }, { expireAt: { gt: now } }],
    },
    data: { remainingQty: { decrement: qty } },
  });
  if (result.count === 0) {
    throw new ConflictException(
      '存单已变更、已过期或剩余数量不足，请刷新后重试',
    );
  }

  const current = await tx.custodyOrder.findUniqueOrThrow({
    where: { id: order.id },
    select: { remainingQty: true, status: true },
  });
  const actualRemaining = current.remainingQty;
  let actualStatus = current.status as CustodyStatusValue;

  if (current.remainingQty === 0) {
    const finished = await tx.custodyOrder.updateMany({
      where: { id: order.id, storeId, status: 'stored', remainingQty: 0 },
      data: { status: 'finished' },
    });
    if (finished.count > 0) {
      actualStatus = 'finished';
    }
  }

  await tx.custodyPickup.create({
    data: {
      custodyOrderId: order.id,
      storeId,
      qty,
      operatorStaffId,
      operatorNameSnapshot: operatorName,
      relatedOrderId,
      pickedAt: now,
      idempotencyKey,
    },
  });

  if (frozenProductId !== null) {
    await deductFrozenPhysicalStock(tx, {
      productId: frozenProductId,
      storeId,
      stockBefore,
      qty,
      operatorStaffId,
      order,
    });
  }

  return { remainingQty: actualRemaining, status: actualStatus };
};
