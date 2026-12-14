// 客存核销事务体：条件扣减 + 事务内回读收口 + 落取出流水（冻结口径追加解冻台账）
import { ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { writeCustodyPickupReleaseLog } from '../../../shared/custody/custody-frozen-log';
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

/**
 * 取出事务体：条件扣减、状态收口、取出流水与解冻台账必须同一事务。
 *
 * 事务内必须回读扣减后的真实状态：并发核销时两笔请求都可能带着同一份旧余量进来，
 * 条件扣减只保证「不超扣」，状态与台账若继续用旧余量计算，会出现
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

  // 条件扣减：并发核销由数据库行数裁决，禁止裸读改写
  const result = await tx.custodyOrder.updateMany({
    where: {
      id: order.id,
      storeId,
      deletedAt: null,
      status: 'stored',
      remainingQty: { gte: qty },
    },
    data: { remainingQty: { decrement: qty } },
  });
  if (result.count === 0) {
    throw new ConflictException('存单已变更或剩余数量不足，请刷新后重试');
  }

  // 回读本事务提交后的真实余量（含并发的其它核销）
  const current = await tx.custodyOrder.findUniqueOrThrow({
    where: { id: order.id },
    select: { remainingQty: true, status: true },
  });
  const actualRemaining = current.remainingQty;
  let actualStatus = current.status as CustodyStatusValue;

  if (current.remainingQty === 0) {
    // 用条件更新收口「已取完」：两笔并发各自扣减也能只有一笔把状态落成 finished
    const finished = await tx.custodyOrder.updateMany({
      where: {
        id: order.id,
        storeId,
        status: 'stored',
        remainingQty: 0,
      },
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

  if (order.stockMode === 'frozen' && order.productId !== null) {
    await writeFrozenReleaseLog(tx, order.productId, storeId, {
      operatorStaffId,
      orderNo: order.orderNo,
      productName: order.productName,
      unit: order.unit,
      qty,
    });
  }

  return { remainingQty: actualRemaining, status: actualStatus };
};

/**
 * 冻结口径取出日志：物理库存不变，记录可用库存（stock − 在存量）的变化。
 *
 * 前后可用库存由台账内部按事务内聚合量回算，调用方不再传单张存单的
 * 旧余量，否则同商品多张冻结单时台账曲线会对不上。
 */
const writeFrozenReleaseLog = async (
  tx: Prisma.TransactionClient,
  productId: number,
  storeId: number,
  params: {
    operatorStaffId: number | null;
    orderNo: string;
    productName: string;
    unit: string;
    qty: number;
  },
): Promise<void> => {
  return writeCustodyPickupReleaseLog(tx, {
    storeId,
    productId,
    productName: params.productName,
    qty: params.qty,
    operatorStaffId: params.operatorStaffId,
    orderNo: params.orderNo,
    note: `客存取出解冻 ${params.qty}${params.unit}（存单 ${params.orderNo}，物理库存未变动）`,
  });
};
