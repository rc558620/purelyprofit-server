import type { Prisma } from '@prisma/client';
import { Money } from '../../../shared/money.utils';
import { isSpaceSessionDeductionProductId } from './space-session-settlement-system-item.shared';
import type { CreateSessionSaleOrderParams } from './space-session-sale-order.service';
import type { CheckoutAssetsResolution } from './space-session-checkout-assets.shared';
import type { SettleSpaceSessionParams } from './space-session-settlement.types';
import type {
  SpaceSessionRenewRecord,
  SpaceSessionSettlement,
  SpaceSessionSettlementRecord,
} from './space-sessions.types';

const VOUCHER_PAYMENT_METHOD = 'groupon_voucher';

/**
 * 开台预付是否由团购券支付：券面金额属于平台侧收入，不是门店现场现金。
 *
 * 只按真实券标识判断（支付方式 / 券码 / 券平台），不能仅凭 `prepaidVoucherFaceAmount > 0`：
 * 历史数据里现金/微信等实收金额曾被误写进券面字段，按金额判断会把现金预付误判成
 * 券预付，导致结账现场现金流水漏记。
 */
const isVoucherPrepaidSession = (
  session: SpaceSessionSettlementRecord,
): boolean => {
  if (
    session.prepaidCustomerPaymentMethod === VOUCHER_PAYMENT_METHOD ||
    session.prepaidPaymentMethod === VOUCHER_PAYMENT_METHOD
  ) {
    return true;
  }
  return Boolean(
    session.prepaidVoucherCode?.trim() ||
    session.prepaidVoucherPlatform?.trim() ||
    session.prepaidGrouponCode?.trim() ||
    session.prepaidGrouponPlatform?.trim(),
  );
};

/** 续费记录是否由团购券支付（券面不属于门店现场现金）：同样只按真实券标识判断 */
const isVoucherRenewRecord = (record: SpaceSessionRenewRecord): boolean =>
  record.paymentMethod === VOUCHER_PAYMENT_METHOD ||
  Boolean(record.grouponCode?.trim()) ||
  Boolean(record.grouponPlatform?.trim());

/** 结账前以现金/微信等非券方式已收的开台预付与续费（结账时才落现金流水） */
const resolvePreCollectedCashMoney = (
  session: SpaceSessionSettlementRecord,
  renewRecords: SpaceSessionRenewRecord[],
): Money => {
  let collected = Money.zero();
  const prepaidFen = session.prepaidAmount ?? 0;
  if (!isVoucherPrepaidSession(session) && prepaidFen > 0) {
    collected = collected.add(Money.fromDbCents(prepaidFen));
  }
  for (const record of renewRecords) {
    if (isVoucherRenewRecord(record)) continue;
    const amount = Money.fromInputYuan(record.amount);
    if (amount.isPositive()) {
      collected = collected.add(amount);
    }
  }
  return collected;
};

/**
 * 现场支付渠道的现金流水金额（元）= 结账权威应收 + 开台/续费阶段已收的非券款项。
 * 券面、会员卡、储值余额抵扣不是门店现场现金收入，不计入；并以上限本次消费毛额
 * 防止预付溢出退款时把应退部分记成收入。
 */
const resolveOnSiteCashFlowAmount = (params: {
  session: SpaceSessionSettlementRecord;
  renewRecords: SpaceSessionRenewRecord[];
  settlement: SpaceSessionSettlement;
  checkoutAssets: CheckoutAssetsResolution;
}): number => {
  const { session, renewRecords, settlement, checkoutAssets } = params;
  const collectedMoney = Money.max(
    checkoutAssets.payableMoney,
    Money.zero(),
  ).add(resolvePreCollectedCashMoney(session, renewRecords));
  const consumptionCapMoney = Money.fromInputYuan(settlement.timeCost)
    .add(Money.fromInputYuan(settlement.itemsCost))
    .add(Money.fromInputYuan(settlement.voucherConsumption));
  return Money.min(
    collectedMoney,
    Money.max(consumptionCapMoney, Money.zero()),
  ).toOutputYuan();
};

/**
 * 结账销售单入参：营业额 / 利润按列表口径（消费毛额）落库，
 * 券面 / 卡抵扣不能被抵扣行抹掉；收款构成按列拆分（现金 / 卡抵扣 / 储值余额）。
 */
export const buildSettlementSaleOrderParams = (
  params: SettleSpaceSessionParams,
  settlement: SpaceSessionSettlement,
  checkoutAssets: CheckoutAssetsResolution,
): Omit<CreateSessionSaleOrderParams, 'transaction'> => ({
  storeId: params.session.storeId,
  checkoutAt: params.checkoutAt,
  // 套餐零应收场景下 paymentMethod=groupon_voucher 表示「团购套餐已付」的资金来源，
  // 不产生现场现金流水；任何按支付渠道统计的口径都必须走 paymentEvents / 现金流，不能直接按本字段归账。
  paymentMethod: params.paymentMethod,
  note: params.note,
  items: settlement.orderItems,
  // 营业额 / 利润按列表口径（消费毛额）落库：券面/卡抵扣不能被抵扣行抹掉
  totalRevenue: settlement.grossRevenue,
  totalProfit: settlement.grossProfit,
  totalQuantity: settlement.totalQuantity,
  // 现场现金流水：券面/卡/余额等非现金抵扣不计入，按权威收款构成落账
  cashFlowAmountOverride: resolveOnSiteCashFlowAmount({
    session: params.session,
    renewRecords: params.renewRecords,
    settlement,
    checkoutAssets,
  }),
  // be-06：收款构成按列拆分（现金 / 卡抵扣 / 储值余额）
  cardDeductAmount: checkoutAssets.cardDeductionMoney.toDbCents(),
  balancePaidAmount: checkoutAssets.balanceDeductionMoney.toDbCents(),
  ...(params.customerPaymentMethod !== undefined
    ? { customerPaymentMethod: params.customerPaymentMethod }
    : {}),
  ...(params.grouponCode !== undefined
    ? { grouponCode: params.grouponCode }
    : {}),
  ...(params.grouponPlatform !== undefined
    ? { grouponPlatform: params.grouponPlatform }
    : {}),
  ...(params.settlementChannel !== undefined
    ? { settlementChannel: params.settlementChannel }
    : {}),
  ...(params.voucherCode !== undefined
    ? { voucherCode: params.voucherCode }
    : {}),
  ...(params.voucherPlatform !== undefined
    ? { voucherPlatform: params.voucherPlatform }
    : {}),
  ...(params.voucherFaceAmount !== undefined
    ? { voucherFaceAmount: params.voucherFaceAmount }
    : {}),
  ...(params.settlementStatus !== undefined
    ? { settlementStatus: params.settlementStatus }
    : {}),
  ...(params.platformReceivable !== undefined
    ? { platformReceivable: params.platformReceivable }
    : {}),
  ...(params.platformSettledAmount !== undefined
    ? { platformSettledAmount: params.platformSettledAmount }
    : {}),
  ...(params.platformFee !== undefined
    ? { platformFee: params.platformFee }
    : {}),
});

/**
 * 结账时重写的会话明细行：金额由元转分，抵扣项取绝对值，
 * 并保留来源标记与规格快照（漏写会导致结账后规格「消失」）。
 */
export const buildSettlementSessionItemRows = (
  sessionId: number,
  settlement: SpaceSessionSettlement,
): Prisma.SpaceSessionItemCreateManyInput[] =>
  settlement.orderItems.map((item, index) => ({
    sessionId,
    productId: item.productId,
    productName: item.productName,
    categoryName: item.categoryName,
    // BUG-7 fix: 统一使用 productId 判定抵扣项，避免 productName 文案变更后判定静默失效
    salePrice: isSpaceSessionDeductionProductId(item.productId)
      ? Money.fromInputYuan(Math.abs(item.salePrice)).toDbCents()
      : Money.fromInputYuan(item.salePrice).toDbCents(),
    profit: isSpaceSessionDeductionProductId(item.productId)
      ? Money.fromInputYuan(Math.abs(item.profit)).toDbCents()
      : Money.fromInputYuan(item.profit).toDbCents(),
    quantity: item.quantity,
    sortOrder: index,
    // 保留来源标记（自助下单已在线支付等），供审计与后续对账
    sourceType: item.sourceType ?? null,
    sourceChannel: item.sourceChannel ?? null,
    sourceOrderNo: item.sourceOrderNo ?? null,
    sourceOrderItemId: item.sourceOrderItemId ?? null,
    // 规格维度必须随结账重写一起保留：销售记录/交班页的非扫码订单
    // 规格展示依赖此处的快照，漏写会导致结账后规格「消失」
    specSignature: item.specSignature ?? null,
    ...(item.specNames && item.specNames.length > 0
      ? { specNames: item.specNames }
      : {}),
  }));
