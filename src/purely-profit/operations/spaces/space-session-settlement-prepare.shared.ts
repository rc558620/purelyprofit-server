// 空间会话结账事务前半程：行锁（与最新行读取合一）→ 最新快照校验 → 合并读取明细并重建权威结算、复核多资产。
//
// 资金安全不变量：
// - 锁顺序保持 space_sessions → spaces（均 FOR UPDATE），锁对象与先后次序和旧版完全一致；
// - 会话状态必须仍为 active、updatedAt 必须与外部快照一致，不一致立即抛错回滚；
// - 权威金额与资产额度仍按事务内最新明细/续费/履约行重算，绝不采信事务外快照金额。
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
import type { CommissionServicesMap } from '../commission/commission-core.service';
import type { SpaceSessionRenewRecord } from '@prisma/client';
import {
  buildCommissionServicesMapFromRows,
  type CommissionServiceConfigRow,
  type LoadedPackageItemRow,
} from './space-session-settlement-commission.shared';
import {
  buildSettlementWithAssets,
  loadSettlementSourceRows,
  type SettlementBuildResult,
} from './space-session-settlement-rebuild.shared';
import {
  lockAndLoadLatestSession,
  lockAndLoadLatestSpace,
  type SettlementLatestSession,
  type SettlementLatestSpace,
} from './space-session-settlement-tx-queries.shared';
import type { SettleSpaceSessionParams } from './space-session-settlement.types';
import type { SpaceSessionSettlementRecord } from './space-sessions.types';

export type {
  SettlementLatestSession,
  SettlementLatestSpace,
} from './space-session-settlement-tx-queries.shared';

export interface PreparedSettlementTransaction extends SettlementBuildResult {
  latestSession: SettlementLatestSession;
  latestSpace: SettlementLatestSpace;
  sessionForSettlement: SpaceSessionSettlementRecord;
  isPackageSession: boolean;
  packageItems: LoadedPackageItemRow[];
  renewRecordRows: SpaceSessionRenewRecord[];
  commissionServicesMap: CommissionServicesMap;
}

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

const assertSessionActiveAndFresh = (
  latestSession: SettlementLatestSession,
  params: SettleSpaceSessionParams,
): void => {
  if (latestSession.status !== PrismaSpaceSessionStatus.active) {
    throw new ConflictException('当前会话已结账，无法重复操作');
  }
  if (
    latestSession.updatedAt.getTime() !== params.session.updatedAt.getTime()
  ) {
    throw new ConflictException('当前会话已变更，请刷新后重试');
  }
};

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
  params: SettleSpaceSessionParams,
): Promise<SettlementLatestSpace> => {
  const latestSpace = await lockAndLoadLatestSpace(
    transaction,
    params.session.spaceId,
  );
  if (!latestSpace) {
    throw new NotFoundException('空间不存在');
  }
  return {
    id: latestSpace.id,
    enableDirtyRoom: latestSpace.enableDirtyRoom,
    name: latestSpace.name ?? params.session.space.name,
    typeName: latestSpace.typeName ?? params.session.space.type.name,
    cleanedAt: latestSpace.cleanedAt ?? null,
  };
};

/** 套餐零应收结账允许团购已付标记；现场仍有应收时禁止再叠加团购券 */
const assertPackageGrouponMarkerConsistent = (
  isPackageSession: boolean,
  sessionForSettlement: SpaceSessionSettlementRecord,
  params: SettleSpaceSessionParams,
  totalAmount: number,
): void => {
  if (
    isPackageSession &&
    hasPackagePaidGrouponMarker(params) &&
    !isPackagePaidOnlyCheckout(sessionForSettlement, totalAmount)
  ) {
    throw spaceSessionPackageBadRequest(
      SPACE_SESSION_PACKAGE_ERROR_CODE.RULE_CONFLICT_PAYMENT,
      '结账金额已变化，请重新预览后再结账',
    );
  }
};

/** 结账事务前半程：按固定顺序锁行并读最新行 → 状态/版本校验 → 合并读明细 → 重建结算并复核资产 */
export const prepareSettlementInTransaction = async (
  transaction: Prisma.TransactionClient,
  params: SettleSpaceSessionParams,
): Promise<PreparedSettlementTransaction> => {
  const latestSession = await lockAndLoadLatestSession(
    transaction,
    params.session.id,
  );
  if (!latestSession) {
    throw new NotFoundException('空间会话不存在');
  }
  assertSessionActiveAndFresh(latestSession, params);

  const sessionForSettlement = mergeLatestPackageFields(
    params.session,
    latestSession,
  );
  const isPackageSession = isSpacePackageSession(sessionForSettlement);
  if (isPackageSession) {
    assertPackageCheckoutAllowed(sessionForSettlement, latestSession, params);
  }
  assertAutoCheckoutSourceDue(latestSession, params);
  const latestSpace = await loadLatestSpaceOrThrow(transaction, params);
  const sourceRows = await loadSettlementSourceRows(transaction, {
    sessionId: params.session.id,
    storeId: params.session.storeId,
    isPackageSession,
  });
  const { freshSettlement, checkoutAssets } = await buildSettlementWithAssets({
    transaction,
    params,
    sessionForSettlement,
    latestSession,
    sourceRows,
  });
  assertPackageGrouponMarkerConsistent(
    isPackageSession,
    sessionForSettlement,
    params,
    freshSettlement.totalAmount,
  );
  const commissionServicesMap = buildCommissionServicesMapFromRows(
    sourceRows.commissionServices as CommissionServiceConfigRow[],
  );
  return {
    latestSession,
    latestSpace,
    sessionForSettlement,
    isPackageSession,
    packageItems: sourceRows.txPackageItems,
    renewRecordRows: sourceRows.txRenewRecords,
    commissionServicesMap,
    freshSettlement,
    checkoutAssets,
  };
};
