import { Money } from '../../../shared/money.utils';
import {
  buildSpaceSessionSettlementCore,
  summarizeSettlementOrderItems,
} from './space-session-settlement-core.shared';
import type {
  CheckoutPreviewFeeMode,
  GrouponVoucherCostSnapshot,
  SpaceSessionItemRecord,
  SpaceSessionRenewRecord,
  SpaceSessionSettlement,
  SpaceSessionSettlementRecord,
} from './space-sessions.types';
import type { SettleSpaceSessionParams } from './space-session-settlement.types';

export { resolveCheckoutPreviewFeeMode } from './space-session-settlement-core.shared';

export const buildSpaceSessionSettlement = (params: {
  session: SpaceSessionSettlementRecord;
  checkoutAt: number;
  payload: CheckoutPreviewFeeMode;
  items: SpaceSessionItemRecord[];
  renewRecords: SpaceSessionRenewRecord[];
  /** 开台团购券对应商品名（纯消费模式正向券面行的展示名来源） */
  voucherProductName?: string | null;
  /** 开台团购券商品的成本快照；用于把券面行利润改为「券面 - 成本」 */
  voucherCost?: GrouponVoucherCostSnapshot;
  /**
   * 会员卡抵扣台位费金额（元，正数）：由结账资产规划层（checkout assets）算出后回填。
   * 缺省 = 无卡抵扣，行为与历史完全一致。
   */
  cardDeductionMoney?: Money;
}): SpaceSessionSettlement => {
  const core = buildSpaceSessionSettlementCore(params);
  const cardDeductionMoney = params.cardDeductionMoney ?? Money.zero();
  const { totalRevenueMoney, totalProfitMoney, totalQuantity } =
    summarizeSettlementOrderItems(core.orderItems);
  return {
    durationMinutes: core.durationMinutes,
    durationLabel: core.durationLabel,
    ...(core.timeFeeMode ? { timeFeeMode: core.timeFeeMode } : {}),
    ...(core.countdownFeeMode
      ? { countdownFeeMode: core.countdownFeeMode }
      : {}),
    timeCost: core.timeCostMoney.toOutputYuan(),
    itemsCost: core.itemsCostMoney.toOutputYuan(),
    renewDeduction: core.renewDeductionMoney.toOutputYuan(),
    prepaidDeduction: core.prepaidDeductionMoney.toOutputYuan(),
    selfOrderDeduction: core.selfOrderDeductionMoney.toOutputYuan(),
    voucherConsumption: core.voucherConsumptionMoney.toOutputYuan(),
    packageConsumption: core.packageConsumptionMoney.toOutputYuan(),
    cardDeduction: cardDeductionMoney.toOutputYuan(),
    totalAmount: totalRevenueMoney.toOutputYuan(),
    orderItems: core.orderItems,
    totalRevenue: totalRevenueMoney.toOutputYuan(),
    totalProfit: totalProfitMoney.toOutputYuan(),
    // 营业额 / 利润口径（= 列表口径）：券面、套餐已付与卡抵扣都是门店真实营收，
    // 不能被抵扣行抹掉；三者为 0 时与 totalRevenue / totalProfit 完全相同。
    grossRevenue: totalRevenueMoney
      .add(core.voucherConsumptionMoney)
      .add(core.packageConsumptionMoney)
      .add(cardDeductionMoney)
      .toOutputYuan(),
    grossProfit: totalProfitMoney
      .add(core.voucherConsumptionMoney)
      .add(core.packageConsumptionMoney)
      .add(cardDeductionMoney)
      .toOutputYuan(),
    consumptionRevenue: totalRevenueMoney
      .add(cardDeductionMoney)
      .toOutputYuan(),
    totalQuantity,
  };
};

/**
 * 构建结账金额的 Money 版本，供 live-preview / renew-preview 等只读预览接口使用。
 * 返回的金额字段全部是 Money 对象，调用方自行决定何时 toOutputYuan()。
 */
export const buildSpaceSessionSettlementMoney = (params: {
  session: SpaceSessionSettlementRecord;
  checkoutAt: number;
  payload: CheckoutPreviewFeeMode;
  items: SpaceSessionItemRecord[];
  renewRecords: SpaceSessionRenewRecord[];
  /** 开台团购券对应商品名（纯消费模式正向券面行的展示名来源） */
  voucherProductName?: string | null;
  /** 开台团购券商品的成本快照；用于把券面行利润改为「券面 - 成本」 */
  voucherCost?: GrouponVoucherCostSnapshot;
}) => {
  const core = buildSpaceSessionSettlementCore(params);
  const { totalRevenueMoney, totalProfitMoney } = summarizeSettlementOrderItems(
    core.orderItems,
  );
  return {
    durationMinutes: core.durationMinutes,
    durationLabel: core.durationLabel,
    timeFeeMode: core.timeFeeMode,
    countdownFeeMode: core.countdownFeeMode,
    timeCostMoney: core.timeCostMoney,
    itemsCostMoney: core.itemsCostMoney,
    renewDeductionMoney: core.renewDeductionMoney,
    prepaidDeductionMoney: core.prepaidDeductionMoney,
    selfOrderDeductionMoney: core.selfOrderDeductionMoney,
    voucherConsumptionMoney: core.voucherConsumptionMoney,
    packageConsumptionMoney: core.packageConsumptionMoney,
    totalAmountMoney: totalRevenueMoney,
    totalRevenueMoney,
    totalProfitMoney,
    orderItems: core.orderItems,
  };
};

/**
 * Bug 1 & 8 fix + R2 fix + B4 fix: 从续费记录中提取最新的团购元数据，
 * 作为结算时团购字段的回退默认值（checkout payload / session.prepaid* 优先）。
 *
 * B4 fix: 不再返回 customerPaymentMethod / settlementChannel，
 * 避免在混合支付场景下篡改真实尾款支付方式。
 * 支付方式应来自 session.prepaid* 或 checkout payload 的显式值。
 */
export const resolveRenewRecordsGrouponFallback = (
  renewRecords: SpaceSessionRenewRecord[],
): {
  grouponCode?: string;
  grouponPlatform?: string;
  voucherFaceAmount?: number;
} => {
  // 从后往前找最后一条有团购信息的续费记录
  for (let i = renewRecords.length - 1; i >= 0; i--) {
    const record = renewRecords[i];
    if (record.grouponCode && record.grouponPlatform) {
      return {
        grouponCode: record.grouponCode,
        grouponPlatform: record.grouponPlatform,
        ...(record.voucherFaceAmount !== undefined
          ? { voucherFaceAmount: record.voucherFaceAmount }
          : {}),
      };
    }
  }
  return {};
};

/** 结算入参中的团购/券元数据片段（供 settleSession 展开） */
export type SettlementPrepaidMetadata = Pick<
  SettleSpaceSessionParams,
  | 'grouponCode'
  | 'grouponPlatform'
  | 'voucherCode'
  | 'voucherPlatform'
  | 'voucherFaceAmount'
  | 'skipPrepaidVoucherPersistence'
>;

/**
 * 构建结算所需的团购/券元数据——两条结账路径（手工结账 / 自动结账）的唯一权威实现。
 *
 * 历史上 `space-session-checkout.service` 与 `space-session-auto-checkout.service`
 * 各写了一份几乎逐行相同的回退链，改一处容易漏另一处，这里是收敛后的版本。
 *
 * 团购码/券码回退链（三级，由高到低）：
 *   1. checkoutPayload —— 手工结账请求的显式入参（自动结账场景无此层）
 *   2. session.prepaid* —— 开台预付快照
 *   3. renewGrouponFallback —— 续费记录中提取的最新团购信息
 *
 * voucherFaceAmount 回退链在此基础上多一条不变量（BUG-3 fix）：
 * 只有从「续费记录回退」时才带 `skipPrepaidVoucherPersistence: true`，
 * 防止续费券面金额被写回 session.prepaidVoucherFaceAmount 污染预付池，
 * 保持「预付池 / 续费池」两池独立。
 */
export const buildSettlementPrepaidMetadata = (params: {
  /** 手工结账的显式入参；自动结账传 undefined 即退化为两级回退 */
  checkoutPayload?: {
    grouponCode?: string;
    grouponPlatform?: string;
    voucherCode?: string;
    voucherPlatform?: string;
    voucherFaceAmount?: number;
  };
  /** 开台预付快照（分） */
  session: {
    prepaidGrouponCode: string | null;
    prepaidGrouponPlatform: string | null;
    prepaidVoucherCode: string | null;
    prepaidVoucherPlatform: string | null;
    prepaidVoucherFaceAmount: number | null;
  };
  /** 由 resolveRenewRecordsGrouponFallback 解析出的续费回退值（元） */
  renewGrouponFallback: ReturnType<typeof resolveRenewRecordsGrouponFallback>;
}): SettlementPrepaidMetadata => {
  const { checkoutPayload, session, renewGrouponFallback } = params;

  const grouponCode =
    checkoutPayload?.grouponCode ??
    session.prepaidGrouponCode ??
    renewGrouponFallback.grouponCode;
  const grouponPlatform =
    checkoutPayload?.grouponPlatform ??
    session.prepaidGrouponPlatform ??
    renewGrouponFallback.grouponPlatform;
  const voucherCode =
    checkoutPayload?.voucherCode ??
    session.prepaidVoucherCode ??
    renewGrouponFallback.grouponCode;
  const voucherPlatform =
    checkoutPayload?.voucherPlatform ??
    session.prepaidVoucherPlatform ??
    renewGrouponFallback.grouponPlatform;

  // 券面金额三选一：payload > 开台预付快照（分 → 元）> 续费回退（标记跳过持久化）
  let voucherFaceAmountTier: Pick<
    SettlementPrepaidMetadata,
    'voucherFaceAmount' | 'skipPrepaidVoucherPersistence'
  > = {};
  if (checkoutPayload?.voucherFaceAmount !== undefined) {
    voucherFaceAmountTier = {
      voucherFaceAmount: checkoutPayload.voucherFaceAmount,
    };
  } else if (session.prepaidVoucherFaceAmount !== null) {
    voucherFaceAmountTier = {
      voucherFaceAmount: Money.fromDbCents(
        session.prepaidVoucherFaceAmount,
      ).toOutputYuan(),
    };
  } else if (renewGrouponFallback.voucherFaceAmount !== undefined) {
    voucherFaceAmountTier = {
      voucherFaceAmount: renewGrouponFallback.voucherFaceAmount,
      skipPrepaidVoucherPersistence: true,
    };
  }

  return {
    ...(grouponCode ? { grouponCode } : {}),
    ...(grouponPlatform ? { grouponPlatform } : {}),
    ...(voucherCode ? { voucherCode } : {}),
    ...(voucherPlatform ? { voucherPlatform } : {}),
    ...voucherFaceAmountTier,
  };
};
