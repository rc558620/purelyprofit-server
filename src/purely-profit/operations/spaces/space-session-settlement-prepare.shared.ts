// 空间会话结账事务前半程：行锁 → 最新快照校验 → 事务内重读明细并重建权威结算、核销多资产。
//
// 所有校验与重建都必须放在结账事务内：前端快照可能过期、期间可能被并发改单，
// 只有事务内最新数据才能作为落账依据（不一致直接抛错回滚整笔结账）。
import { ConflictException, NotFoundException } from '@nestjs/common';
import {
  SpaceSessionStatus as PrismaSpaceSessionStatus,
  type Prisma,
} from '@prisma/client';

import { assertAutoCheckoutDue } from './space-session-auto-checkout.shared';
import {
  SPACE_SESSION_PACKAGE_ERROR_CODE,
  spaceSessionPackageBadRequest,
  spaceSessionPackageConflict,
} from './space-session-package.errors';
import {
  assertSpacePackageCheckoutPayload,
  hasPackagePaidGrouponMarker,
  isPackagePaidOnlyCheckout,
  isSpacePackageSession,
} from './space-session-package-settlement.shared';
import type { PackageCommissionItemSource } from './space-session-settlement-commission.shared';
import {
  buildSettlementWithAssets,
  loadSettlementSourceRows,
  type SettlementBuildResult,
} from './space-session-settlement-rebuild.shared';
import type { SettleSpaceSessionParams } from './space-session-settlement.types';
import type { SpaceSessionSettlementRecord } from './space-sessions.types';

/** 事务内读取的最新会话行（结账判定与资产核销的权威字段） */
export interface SettlementLatestSession {
  status: PrismaSpaceSessionStatus;
  updatedAt: Date;
  reservationId: number | null;
  guestName: string | null;
  guestPhone: string | null;
  startTime: Date;
  countdownMinutes: number | null;
  spaceId: number;
  customerId: number | null;
  activeCardId: number | null;
  voucherOrderId: number | null;
  packageSpacePolicy: string | null;
  packageIncludedMinutes: number | null;
  packageHourlyRateFen: number | null;
  packagePaidAmountFen: number | null;
  packageCostFen: number | null;
  packageNameSnapshot: string | null;
}

/** 事务内 `space` 行最小快照（决定结账后空间状态） */
export interface SettlementLatestSpace {
  id: number;
  enableDirtyRoom: boolean;
}

export interface PreparedSettlementTransaction extends SettlementBuildResult {
  latestSession: SettlementLatestSession;
  latestSpace: SettlementLatestSpace;
  isPackageSession: boolean;
  packageItems: PackageCommissionItemSource[];
}

const LATEST_SESSION_SELECT = {
  status: true,
  updatedAt: true,
  reservationId: true,
  guestName: true,
  guestPhone: true,
  startTime: true,
  // 前端「到期即时触发」的服务端守卫需要它判定是否真的到期
  countdownMinutes: true,
  spaceId: true,
  // be-06：多资产核销必须在事务内读最新会员/绑卡关系，避免用事务外快照扣错账户
  customerId: true,
  activeCardId: true,
  // 空间套餐冻结字段：以事务内最新行重建结算，防止外部快照漂移
  voucherOrderId: true,
  packageSpacePolicy: true,
  packageIncludedMinutes: true,
  packageHourlyRateFen: true,
  packagePaidAmountFen: true,
  packageCostFen: true,
  packageNameSnapshot: true,
} as const;

/** 事务内锁定会话行与空间行，串行化同会话 / 同空间的并发结账 */
const lockSettlementRows = async (
  transaction: Prisma.TransactionClient,
  session: { id: number; spaceId: number },
): Promise<void> => {
  await transaction.$queryRaw`
    SELECT id
    FROM space_sessions
    WHERE id = ${session.id}
    FOR UPDATE
  `;
  await transaction.$queryRaw`
    SELECT id
    FROM spaces
    WHERE id = ${session.spaceId}
    FOR UPDATE
  `;
};

/** 事务内读最新会话并校验状态 / 快照版本，返回权威行 */
const loadLatestSessionOrThrow = async (
  transaction: Prisma.TransactionClient,
  params: SettleSpaceSessionParams,
): Promise<SettlementLatestSession> => {
  const latestSession = await transaction.spaceSession.findUnique({
    where: { id: params.session.id },
    select: LATEST_SESSION_SELECT,
  });

  if (!latestSession) {
    throw new NotFoundException('空间会话不存在');
  }

  if (latestSession.status !== PrismaSpaceSessionStatus.active) {
    throw new ConflictException('当前会话已结账，无法重复操作');
  }

  if (
    latestSession.updatedAt.getTime() !== params.session.updatedAt.getTime()
  ) {
    throw new ConflictException('当前会话已变更，请刷新后重试');
  }

  return latestSession;
};

/** 事务内读到的最新套餐冻结字段覆盖外部快照（未返回的旧 mock 字段保持原值） */
const mergeLatestPackageFields = (
  session: SpaceSessionSettlementRecord,
  latest: Partial<
    Pick<
      SettlementLatestSession,
      | 'voucherOrderId'
      | 'packageSpacePolicy'
      | 'packageIncludedMinutes'
      | 'packageHourlyRateFen'
      | 'packagePaidAmountFen'
      | 'packageCostFen'
      | 'packageNameSnapshot'
    >
  >,
): SpaceSessionSettlementRecord => ({
  ...session,
  ...(latest.voucherOrderId !== undefined
    ? { voucherOrderId: latest.voucherOrderId }
    : {}),
  ...(latest.packageSpacePolicy !== undefined
    ? { packageSpacePolicy: latest.packageSpacePolicy }
    : {}),
  ...(latest.packageIncludedMinutes !== undefined
    ? { packageIncludedMinutes: latest.packageIncludedMinutes }
    : {}),
  ...(latest.packageHourlyRateFen !== undefined
    ? { packageHourlyRateFen: latest.packageHourlyRateFen }
    : {}),
  ...(latest.packagePaidAmountFen !== undefined
    ? { packagePaidAmountFen: latest.packagePaidAmountFen }
    : {}),
  ...(latest.packageCostFen !== undefined
    ? { packageCostFen: latest.packageCostFen }
    : {}),
  ...(latest.packageNameSnapshot !== undefined
    ? { packageNameSnapshot: latest.packageNameSnapshot }
    : {}),
});

/** 空间套餐会话的结账约束：禁止自动结账，且支付 / 核销载荷必须满足套餐口径 */
const assertPackageCheckoutAllowed = (
  session: SpaceSessionSettlementRecord,
  latestSession: SettlementLatestSession,
  params: SettleSpaceSessionParams,
): void => {
  if (params.source === 'auto') {
    throw spaceSessionPackageConflict(
      SPACE_SESSION_PACKAGE_ERROR_CODE.RULE_CONFLICT_PAYMENT,
      '空间套餐会话不支持自动结账，请由收银员手动确认结账',
    );
  }
  assertSpacePackageCheckoutPayload({
    session,
    allowPackagePaidGroupon: true,
    payload: {
      paymentMethod: params.paymentMethod,
      customerPaymentMethod: params.customerPaymentMethod,
      grouponCode: params.grouponCode,
      grouponPlatform: params.grouponPlatform,
      voucherCode: params.voucherCode,
      voucherPlatform: params.voucherPlatform,
      voucherFaceAmount: params.voucherFaceAmount,
      platformReceivable: params.platformReceivable,
      platformSettledAmount: params.platformSettledAmount,
      platformFee: params.platformFee,
      settlementChannel: params.settlementChannel,
      settlementStatus: params.settlementStatus,
      settlements: params.settlements,
      activeCardId: latestSession.activeCardId,
    },
  });
};

// 前端「到期即时触发」的服务端守卫：只有真到期才允许 source=auto 落库。
// 手动结账（source 缺省）不受此限制：收银可以随时提前结账。
const assertAutoCheckoutSourceDue = (
  latestSession: SettlementLatestSession,
  params: SettleSpaceSessionParams,
): void => {
  if (params.source !== 'auto') {
    return;
  }
  assertAutoCheckoutDue({
    startTime: latestSession.startTime,
    countdownMinutes: latestSession.countdownMinutes,
    now: Date.now(),
  });
};

const loadLatestSpaceOrThrow = async (
  transaction: Prisma.TransactionClient,
  spaceId: number,
): Promise<SettlementLatestSpace> => {
  const latestSpace = await transaction.space.findUnique({
    where: { id: spaceId },
    select: { id: true, enableDirtyRoom: true },
  });
  if (!latestSpace) {
    throw new NotFoundException('空间不存在');
  }
  return latestSpace;
};

/** 结账事务前半程：锁行 → 校验最新会话/空间 → 重建权威结算并核销多资产 */
export const prepareSettlementInTransaction = async (
  transaction: Prisma.TransactionClient,
  params: SettleSpaceSessionParams,
): Promise<PreparedSettlementTransaction> => {
  await lockSettlementRows(transaction, params.session);
  const latestSession = await loadLatestSessionOrThrow(transaction, params);
  const sessionForSettlement = mergeLatestPackageFields(
    params.session,
    latestSession,
  );
  const isPackageSession = isSpacePackageSession(sessionForSettlement);
  if (isPackageSession) {
    assertPackageCheckoutAllowed(sessionForSettlement, latestSession, params);
  }
  assertAutoCheckoutSourceDue(latestSession, params);
  const latestSpace = await loadLatestSpaceOrThrow(
    transaction,
    params.session.spaceId,
  );
  const sourceRows = await loadSettlementSourceRows(
    transaction,
    params.session.id,
    isPackageSession,
  );
  const { freshSettlement, checkoutAssets } = await buildSettlementWithAssets({
    transaction,
    params,
    sessionForSettlement,
    latestSession,
    sourceRows,
  });
  // 套餐零应收结账允许团购已付标记；现场仍有应收时禁止再叠加团购券
  if (
    isPackageSession &&
    hasPackagePaidGrouponMarker(params) &&
    !isPackagePaidOnlyCheckout(
      sessionForSettlement,
      freshSettlement.totalAmount,
    )
  ) {
    throw spaceSessionPackageBadRequest(
      SPACE_SESSION_PACKAGE_ERROR_CODE.RULE_CONFLICT_PAYMENT,
      '结账金额已变化，请重新预览后再结账',
    );
  }
  return {
    latestSession,
    latestSpace,
    isPackageSession,
    packageItems: sourceRows.txPackageItems,
    freshSettlement,
    checkoutAssets,
  };
};
