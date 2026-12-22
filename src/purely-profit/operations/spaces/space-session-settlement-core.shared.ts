// 空间会话结算核心：构建 orderItems 与金额中间值（普通会话 / 空间套餐共用）
import { SpaceBillingMode as PrismaSpaceBillingMode } from '@prisma/client';
import { Money } from '../../../shared/money.utils';
import {
  sumLineTotalMoney,
  sumLineProfitMoney,
} from './space-session-items.shared';
import {
  buildSelfOrderDeductionOrderItems,
  resolveCardDeductionOrderItem,
  resolveGrouponVoucherConsumptionItem,
  resolvePrepaidDeductionOrderItem,
  resolveRenewDeductionOrderItem,
  resolveSpaceTimeBillingOrderItem,
} from './space-session-settlement-lines.shared';
import {
  calcDurationMinutes,
  formatDurationLabel,
} from './space-session-settlement-time.shared';
import {
  buildEmptySettlementOrderItem,
  isNonQuantitySystemItem,
  sumSelfOrderDeductionMoney,
} from './space-session-settlement-system-item.shared';
import {
  isSpacePackageSession,
  resolveSpacePackageSettlement,
} from './space-session-package-settlement.shared';
import type {
  CheckoutPreviewFeeMode,
  GrouponVoucherCostSnapshot,
  SpaceSessionItemRecord,
  SpaceSessionRecord,
  SpaceSessionRenewRecord,
  SpaceSessionSettlementRecord,
} from './space-sessions.types';

export interface SpaceSessionSettlementCoreInput {
  session: SpaceSessionSettlementRecord;
  checkoutAt: number;
  payload: CheckoutPreviewFeeMode;
  items: SpaceSessionItemRecord[];
  renewRecords: SpaceSessionRenewRecord[];
  voucherProductName?: string | null;
  voucherCost?: GrouponVoucherCostSnapshot;
  cardDeductionMoney?: Money;
}

export type SpaceSessionSettlementCoreResult = {
  orderItems: SpaceSessionItemRecord[];
  itemsCostMoney: Money;
  durationMinutes: number;
  durationLabel: string;
  timeFeeMode: CheckoutPreviewFeeMode['timeFeeMode'] | undefined;
  countdownFeeMode: CheckoutPreviewFeeMode['countdownFeeMode'] | undefined;
  timeCostMoney: Money;
  renewDeductionMoney: Money;
  prepaidDeductionMoney: Money;
  selfOrderDeductionMoney: Money;
  voucherConsumptionMoney: Money;
  packageConsumptionMoney: Money;
};

/** 结账结算核心：构建 orderItems 并计算所有金额中间值 */
export const buildSpaceSessionSettlementCore = (
  params: SpaceSessionSettlementCoreInput,
): SpaceSessionSettlementCoreResult => {
  const { session, checkoutAt, payload, items, renewRecords } = params;
  const packageBreakdown = isSpacePackageSession(session)
    ? resolveSpacePackageSettlement({ session, checkoutAt })
    : null;
  const orderItems = items.map((item) => ({ ...item }));
  const itemsCostMoney = sumLineTotalMoney(items);
  const durationMinutes = calcDurationMinutes(
    session.startTime.getTime(),
    checkoutAt,
  );
  const durationLabel = formatDurationLabel(durationMinutes);
  const { timeFeeMode, countdownFeeMode } = resolveSpaceSessionFeeMode(
    session,
    renewRecords,
    payload,
  );

  let timeCostMoney = Money.zero();
  if (packageBreakdown) {
    if (packageBreakdown.spaceFeeItem) {
      orderItems.unshift(packageBreakdown.spaceFeeItem);
    }
    timeCostMoney = packageBreakdown.spaceFeeMoney;
  } else {
    const timeBilling = resolveSpaceTimeBillingOrderItem({
      session,
      checkoutAt,
      timeFeeMode: timeFeeMode ?? 'timed',
      durationLabel,
    });
    if (timeBilling) {
      orderItems.unshift(timeBilling.orderItem);
      timeCostMoney = timeBilling.timeCostMoney;
    }
  }

  // 套餐会话：已付只结清套餐，禁止续费/预付/券面通用抵扣再抵一次
  let renewDeductionMoney = Money.zero();
  let prepaidDeductionMoney = Money.zero();
  let voucherConsumptionMoney = Money.zero();
  if (!packageBreakdown) {
    const renew = resolveRenewDeductionOrderItem(renewRecords);
    renewDeductionMoney = renew.renewDeductionMoney;
    if (renew.orderItem) orderItems.push(renew.orderItem);

    const voucherConsumption = resolveGrouponVoucherConsumptionItem({
      session,
      voucherProductName: params.voucherProductName,
      voucherCost: params.voucherCost,
    });
    voucherConsumptionMoney = voucherConsumption.voucherConsumptionMoney;
    if (voucherConsumption.orderItem) {
      orderItems.push(voucherConsumption.orderItem);
    }

    const prepaid = resolvePrepaidDeductionOrderItem(session);
    prepaidDeductionMoney = prepaid.prepaidDeductionMoney;
    if (prepaid.orderItem) orderItems.push(prepaid.orderItem);
  }

  const selfOrderDeductionMoney = sumSelfOrderDeductionMoney(items);
  orderItems.push(...buildSelfOrderDeductionOrderItems(items));

  if (packageBreakdown) {
    // 消费父行 → 等额已付行：两行相消后合计只剩余现场加购与空间费
    orderItems.push(packageBreakdown.packageConsumptionItem);
    if (packageBreakdown.packagePaidItem) {
      orderItems.push(packageBreakdown.packagePaidItem);
    }
  }

  const cardDeductionItem = resolveCardDeductionOrderItem(
    params.cardDeductionMoney ?? Money.zero(),
  );
  if (cardDeductionItem) orderItems.push(cardDeductionItem);

  if (orderItems.length === 0) {
    orderItems.push(buildEmptySettlementOrderItem());
  }

  return {
    orderItems,
    itemsCostMoney,
    durationMinutes,
    durationLabel,
    timeFeeMode,
    countdownFeeMode,
    timeCostMoney,
    renewDeductionMoney,
    prepaidDeductionMoney,
    selfOrderDeductionMoney,
    voucherConsumptionMoney,
    packageConsumptionMoney: packageBreakdown?.consumptionMoney ?? Money.zero(),
  };
};

export const resolveCheckoutPreviewFeeMode = (
  session: Pick<
    SpaceSessionRecord,
    'billingMode' | 'voucherOrderId' | 'packageSpacePolicy'
  >,
  payload: CheckoutPreviewFeeMode,
  renewRecords: SpaceSessionRenewRecord[],
): CheckoutPreviewFeeMode => {
  if (isSpacePackageSession(session)) {
    return session.billingMode === PrismaSpaceBillingMode.items
      ? {}
      : { timeFeeMode: 'timed' };
  }
  if (session.billingMode === PrismaSpaceBillingMode.items) {
    return {};
  }

  return resolveSpaceSessionFeeMode(session, renewRecords, payload);
};

export const resolveSpaceSessionFeeMode = (
  session: Pick<
    SpaceSessionRecord,
    'billingMode' | 'voucherOrderId' | 'packageSpacePolicy'
  >,
  renewRecords: SpaceSessionRenewRecord[],
  payload: CheckoutPreviewFeeMode,
): Required<CheckoutPreviewFeeMode> => {
  if (isSpacePackageSession(session)) {
    // 套餐锁定计费：忽略前端口径，禁止按一口价/倒计时固定价结算
    return { timeFeeMode: 'timed', countdownFeeMode: 'timed' };
  }
  if (session.billingMode === PrismaSpaceBillingMode.items) {
    return {
      timeFeeMode: 'timed',
      countdownFeeMode: 'timed',
    };
  }

  if (session.billingMode === PrismaSpaceBillingMode.countdown) {
    const countdownFeeMode =
      payload.countdownFeeMode ??
      (payload.timeFeeMode === 'unit_price'
        ? 'fixed'
        : payload.timeFeeMode === 'timed'
          ? 'timed'
          : renewRecords.length > 0
            ? 'timed'
            : 'fixed');

    return {
      timeFeeMode: countdownFeeMode === 'fixed' ? 'unit_price' : 'timed',
      countdownFeeMode,
    };
  }

  return {
    timeFeeMode: payload.timeFeeMode ?? 'timed',
    countdownFeeMode: payload.countdownFeeMode ?? 'timed',
  };
};

/** 供 buildSpaceSessionSettlement 复用的金额汇总辅助（避免重复计算）。 */
export const summarizeSettlementOrderItems = (
  orderItems: SpaceSessionItemRecord[],
): {
  totalRevenueMoney: Money;
  totalProfitMoney: Money;
  totalQuantity: number;
} => {
  const totalRevenueMoney = sumLineTotalMoney(orderItems);
  const totalProfitMoney = sumLineProfitMoney(orderItems);
  const totalQuantity = orderItems.reduce(
    (sum, item) =>
      sum + (isNonQuantitySystemItem(item.productId) ? 0 : item.quantity),
    0,
  );
  return { totalRevenueMoney, totalProfitMoney, totalQuantity };
};
