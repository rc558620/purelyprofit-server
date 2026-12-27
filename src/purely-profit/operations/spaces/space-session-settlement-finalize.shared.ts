// 空间结算事务尾段：明细重写 → 提成结算落库 → 会话条件回写（status: active 抢占兜底）→ 预约/空间状态推导。
// 写入顺序与原 updateSettledSession 完全一致，不新增表锁、不调整跨表加锁先后。
import { ConflictException } from '@nestjs/common';
import {
  Prisma,
  SpaceSessionStatus as PrismaSpaceSessionStatus,
} from '@prisma/client';
import type { CommissionAssignmentRecord } from '../commission/commission.types';
import type { SpaceSessionSettlement } from './space-sessions.types';
import type {
  SpaceSessionItemRow,
  SpaceSessionRecord,
} from './space-sessions.types';
import type { SettleSpaceSessionParams } from './space-session-settlement.types';
import type { PersistSettlementContext } from './space-session-settlement-persist.shared';
import type { PreparedSettlementTransaction } from './space-session-settlement-prepare.shared';
import type { SettlementOutcome } from './space-session-settlement-persist.shared';
import { buildCheckoutSettlementData } from './space-session-checkout-data.shared';
import { buildSettlementSessionItemRows } from './space-session-settlement-order.shared';
import { recomputeAndSettleCommissions } from './space-session-settlement-commission.shared';
import { loadSpaceBackStatusFacts } from './space-session-settlement-tx-queries.shared';
import type { SalesRecordResponseDto } from '../sales-record/dto/sales-record.dto';

interface FinalizeSettlementInput {
  transaction: Prisma.TransactionClient;
  context: PersistSettlementContext;
  createdOrder: SalesRecordResponseDto;
}

/** 结账侧团购/券/平台字段 + 提成快照 → 会话落库更新数据（公式与原函数同一调用） */
const buildSessionUpdateData = (params: {
  params: SettleSpaceSessionParams;
  settlement: SpaceSessionSettlement;
  saleOrderId: number;
  commissionAssignments?: CommissionAssignmentRecord[];
}): Record<string, unknown> =>
  buildCheckoutSettlementData({
    checkoutAt: params.params.checkoutAt,
    freshSettlement: params.settlement,
    saleOrderId: params.saleOrderId,
    grouponCode: params.params.grouponCode,
    grouponPlatform: params.params.grouponPlatform,
    customerPaymentMethod: params.params.customerPaymentMethod,
    settlementChannel: params.params.settlementChannel,
    voucherCode: params.params.voucherCode,
    voucherPlatform: params.params.voucherPlatform,
    voucherFaceAmount: params.params.voucherFaceAmount,
    skipPrepaidVoucherPersistence: params.params.skipPrepaidVoucherPersistence,
    settlementStatus: params.params.settlementStatus,
    platformReceivable: params.params.platformReceivable,
    platformSettledAmount: params.params.platformSettledAmount,
    platformFee: params.params.platformFee,
    timeFeeMode: params.params.timeFeeMode,
    commissionAssignments: params.commissionAssignments,
  });

/** 删除旧明细并按原 createMany 批量写入结算明细；返回写入行与共享落库时间戳供内存响应组装复用 */
const rewriteSessionItems = async (
  transaction: Prisma.TransactionClient,
  sessionId: number,
  settlement: SpaceSessionSettlement,
): Promise<{
  rows: SpaceSessionItemRow[];
}> => {
  const itemInputs = buildSettlementSessionItemRows(sessionId, settlement);
  const insertedAt = new Date();
  await transaction.spaceSessionItem.deleteMany({ where: { sessionId } });
  await transaction.spaceSessionItem.createMany({
    data: itemInputs.map((row) => ({ ...row, createdAt: insertedAt })),
  });
  return { rows: toSessionItemRows(itemInputs, insertedAt) };
};

const toSessionItemRows = (
  itemInputs: Prisma.SpaceSessionItemCreateManyInput[],
  insertedAt: Date,
): SpaceSessionItemRow[] =>
  itemInputs.map((row, index) => ({
    // 响应 mapper 与护理档案快照均不读取 sessionItem.id（只按 sortOrder 排序展示字段），
    // 用稳定序号填充内存类型即可避免回查刚写入的行。
    id: index + 1,
    sessionId: row.sessionId,
    productId: row.productId,
    productName: row.productName,
    categoryName: row.categoryName,
    salePrice: row.salePrice,
    profit: row.profit,
    quantity: row.quantity,
    sortOrder: row.sortOrder ?? index,
    sourceType: row.sourceType ?? null,
    sourceChannel: row.sourceChannel ?? null,
    sourceOrderNo: row.sourceOrderNo ?? null,
    sourceOrderItemId: row.sourceOrderItemId ?? null,
    specSignature: row.specSignature ?? null,
    specNames: (row.specNames ?? null) as Prisma.JsonValue | null,
    createdAt: insertedAt,
  }));

/** 组装已结算会话返回对象：标量字段取 sessionForSettlement + 本次 update data，关联行取事务内已读写结果 */
const buildSettledSessionRecord = (input: {
  prepared: PreparedSettlementTransaction;
  params: SettleSpaceSessionParams;
  updateData: Record<string, unknown>;
  itemRows: SpaceSessionItemRow[];
}): SpaceSessionRecord => {
  const { prepared, updateData, itemRows } = input;
  const { latestSpace } = prepared;
  const base = prepared.sessionForSettlement;
  return {
    ...base,
    ...updateData,
    status: PrismaSpaceSessionStatus.settled,
    updatedAt: new Date(),
    space: {
      id: latestSpace.id,
      name: latestSpace.name ?? base.space.name,
      enableDirtyRoom: latestSpace.enableDirtyRoom,
      type: { name: latestSpace.typeName ?? base.space.type.name },
    },
    sessionItems: itemRows,
    sessionRenewRecords: prepared.renewRecordRows,
    packageItems: prepared.packageItems,
  } as unknown as SpaceSessionRecord;
};

const updateSettledSession = async (
  input: FinalizeSettlementInput,
  itemRows: SpaceSessionItemRow[],
): Promise<SpaceSessionRecord> => {
  const { transaction, context, createdOrder } = input;
  const { params, prepared, services } = context;
  const commissionAssignments = await recomputeAndSettleCommissions(
    services.commissionCoreService,
    transaction,
    params,
    {
      packageItems: prepared.packageItems,
      isPackageSession: prepared.isPackageSession,
      servicesMap: prepared.commissionServicesMap,
    },
  );
  const updateData = buildSessionUpdateData({
    params,
    settlement: prepared.freshSettlement,
    saleOrderId: Number(createdOrder.id),
    commissionAssignments,
  });
  // 数据库层 active → settled 条件抢占兜底：配合外层 FOR UPDATE + Redis 锁双保险，
  // 命中 0 行说明状态已被并发改变，立即抛冲突回滚整个事务（不静默少更新）。
  const updated = await transaction.spaceSession.updateMany({
    where: {
      id: params.session.id,
      status: PrismaSpaceSessionStatus.active,
    },
    data: updateData as Prisma.SpaceSessionUpdateManyMutationInput,
  });
  if (updated.count !== 1) {
    throw new ConflictException('当前会话已结账，无法重复操作');
  }
  return buildSettledSessionRecord({
    prepared,
    params: input.context.params,
    updateData,
    itemRows,
  });
};

/** 取消匹配预约并在事务内推导结账后空间状态（状态事实合并为 1 条 SQL 查回） */
const resolveSettlementOutcome = async (
  transaction: Prisma.TransactionClient,
  context: PersistSettlementContext,
  cleanedAt: Date | null,
): Promise<SettlementOutcome> => {
  const { reservationsStateService } = context.services;
  const { latestSession, latestSpace } = context.prepared;
  const cancelledReservationId =
    await reservationsStateService.cancelMatchedReservationAfterCheckout(
      transaction,
      {
        reservationId: latestSession.reservationId,
        guestName: latestSession.guestName,
        guestPhone: latestSession.guestPhone,
        startTime: latestSession.startTime,
        spaceId: latestSession.spaceId,
      },
    );
  const facts = await loadSpaceBackStatusFacts(transaction, latestSpace.id);
  const spaceStatus =
    await reservationsStateService.resolveReservationBackStatus(
      transaction,
      latestSpace.id,
      latestSpace.enableDirtyRoom,
      { ...facts, cleanedAt },
    );
  return { cancelledReservationId, spaceStatus };
};

/** 结账事务尾段：严格按原顺序执行明细重写 → 提成与会话回写 → 预约/空间状态推导 */
export const finalizeSettlementTransaction = async (
  input: FinalizeSettlementInput,
): Promise<{
  session: SpaceSessionRecord;
  outcome: SettlementOutcome;
}> => {
  const { transaction, context } = input;
  const { rows: itemRows } = await rewriteSessionItems(
    transaction,
    context.params.session.id,
    context.prepared.freshSettlement,
  );
  const session = await updateSettledSession(input, itemRows);
  const cleanedAt = context.prepared.latestSpace.cleanedAt ?? null;
  const outcome = await resolveSettlementOutcome(
    transaction,
    context,
    cleanedAt,
  );
  return { session, outcome };
};
