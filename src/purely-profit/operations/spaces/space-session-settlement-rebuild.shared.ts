// 空间会话结账事务内的权威结算重建与多资产核销。
//
// 结账不得采信事务外快照 / 前端金额：必须重读事务内明细、按权威口径重建结算，
// 并以重建结果重算卡 / 券 / 余额额度后与前端 expectedPayable 比对。
import type {
  Prisma,
  SpaceSessionItem,
  SpaceSessionRenewRecord,
} from '@prisma/client';

import {
  resolveCheckoutAssets,
  type CheckoutAssetsResolution,
} from './space-session-checkout-assets.shared';
import {
  SPACE_SESSION_PACKAGE_ERROR_CODE,
  spaceSessionPackageConflict,
} from './space-session-package.errors';
import type { PackageCommissionItemSource } from './space-session-settlement-commission.shared';
import { buildSpaceSessionSettlement } from './space-session-settlement.shared';
import type { SettleSpaceSessionParams } from './space-session-settlement.types';
import {
  mapRenewRecordRows,
  mapSessionItemRows,
} from './space-sessions.mapper';
import type {
  SpaceSessionSettlement,
  SpaceSessionSettlementRecord,
} from './space-sessions.types';

/** 事务内重读的会话明细来源（避免使用事务外预加载快照） */
export interface SettlementSourceRows {
  txSessionItems: SpaceSessionItem[];
  txRenewRecords: SpaceSessionRenewRecord[];
  txPackageItems: PackageCommissionItemSource[];
}

/** 事务内重建结算 + 多资产核销的产物 */
export interface SettlementBuildResult {
  freshSettlement: SpaceSessionSettlement;
  checkoutAssets: CheckoutAssetsResolution;
}

interface BuildSettlementAssetsInput {
  transaction: Prisma.TransactionClient;
  params: SettleSpaceSessionParams;
  sessionForSettlement: SpaceSessionSettlementRecord;
  latestSession: {
    customerId: number | null;
    activeCardId: number | null;
  };
  sourceRows: SettlementSourceRows;
}

/**
 * 事务内重读 sessionItems / renewRecords / 套餐履约行，以事务内最新数据重建结算，
 * 避免事务外预加载快照与实际数据不一致导致并发追加的商品被静默删除（BUG-1）。
 */
export const loadSettlementSourceRows = async (
  transaction: Prisma.TransactionClient,
  sessionId: number,
  isPackageSession: boolean,
): Promise<SettlementSourceRows> => {
  const txSessionItems = await transaction.spaceSessionItem.findMany({
    where: { sessionId },
    orderBy: { sortOrder: 'asc' },
  });
  const txRenewRecords = await transaction.spaceSessionRenewRecord.findMany({
    where: { sessionId },
    orderBy: { id: 'asc' },
  });
  if (isPackageSession && txRenewRecords.length > 0) {
    throw spaceSessionPackageConflict(
      SPACE_SESSION_PACKAGE_ERROR_CODE.RULE_CONFLICT_PAYMENT,
      '空间套餐会话不支持续费抵扣，请按套餐约定费率结算',
    );
  }
  // 套餐履约行只读：事务内读取用于服务提成与护理档案，不参与明细重建
  const txPackageItems: PackageCommissionItemSource[] = isPackageSession
    ? await transaction.spaceSessionPackageItem.findMany({
        where: { sessionId },
        orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
        include: {
          assignments: {
            select: {
              technicianId: true,
              technicianNameSnapshot: true,
              times: true,
            },
            orderBy: [{ technicianId: 'asc' }],
          },
        },
      })
    : [];
  return { txSessionItems, txRenewRecords, txPackageItems };
};

/** 以事务内重建的权威结算重算多资产核销额度，并在有卡抵扣时重建含卡抵扣行的最终结算 */
export const buildSettlementWithAssets = async (
  input: BuildSettlementAssetsInput,
): Promise<SettlementBuildResult> => {
  const { transaction, params, latestSession, sourceRows } = input;
  const settlementInput = {
    session: input.sessionForSettlement,
    checkoutAt: params.checkoutAt,
    payload: {
      timeFeeMode: params.settlement.timeFeeMode,
      countdownFeeMode: params.settlement.countdownFeeMode,
    },
    items: mapSessionItemRows(sourceRows.txSessionItems),
    renewRecords: mapRenewRecordRows(sourceRows.txRenewRecords),
    voucherProductName: params.voucherProductName,
    voucherCost: params.voucherCost,
  };
  // 第一遍：不含卡抵扣行，得到「抵扣前应收」——它是卡/券/余额各自额度上限的基准
  const baseSettlement = buildSpaceSessionSettlement(settlementInput);
  // be-06：多资产核销额度在事务内按权威结算重算（不采信前端金额），
  // 并与前端 expectedPayable 比对；任何不一致都会在此抛错并回滚整笔结账。
  const checkoutAssets = await resolveCheckoutAssets(transaction, {
    baseSettlement,
    settlements: params.settlements ?? [],
    expectedPayable: params.expectedPayable,
    session: {
      id: params.session.id,
      storeId: params.session.storeId,
      customerId: latestSession.customerId,
      activeCardId: latestSession.activeCardId,
      startTime: params.session.startTime,
    },
  });
  // 第二遍：把会员卡抵扣行计入明细（负向行，汇总时按卡口径加回营业额）
  const freshSettlement = checkoutAssets.cardDeductionMoney.isPositive()
    ? buildSpaceSessionSettlement({
        ...settlementInput,
        cardDeductionMoney: checkoutAssets.cardDeductionMoney,
      })
    : baseSettlement;
  return { freshSettlement, checkoutAssets };
};
