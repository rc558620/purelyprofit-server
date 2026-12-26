import { ConflictException } from '@nestjs/common';
import Decimal from 'decimal.js';
import { Money } from '../../../shared/money.utils';
import type {
  PlatformMembershipBeanLogDto,
  PlatformMembershipBeanLogsResponseDto,
  PlatformMembershipOrderResponseDto,
  PlatformMembershipOrdersOverviewDto,
  PlatformMembershipPointsLogDto,
  PlatformMembershipPointsLogsResponseDto,
} from './dto/platform-membership-response.dto';
import {
  BEAN_DEDUCT_LIMIT,
  BEAN_DEDUCT_RATE,
  POINTS_DEDUCT_LIMIT,
  POINTS_RATE,
} from './platform-membership.constants';
import type {
  BeanTypeValue,
  PaymentCalculationResult,
  PointsTypeValue,
  StoreMembershipOrderRecord,
  StoreMembershipPointsLogRecord,
  StorePartnerBeanLogRecord,
  StorePartnerRecord,
} from './platform-membership.types';

type ApprovedPartnerLike = Pick<
  StorePartnerRecord,
  'status' | 'beanBalance' | 'totalEarnedBeans' | 'totalWithdrawnBeans'
>;

export function buildOrdersOverview(
  orders: StoreMembershipOrderRecord[],
): PlatformMembershipOrdersOverviewDto {
  // 只统计**已支付**订单：接入真实支付后会出现 pending / failed 订单，
  // 把它们算进「累计消费」会让商家看到一笔自己根本没付过的钱。
  // 历史数据全为 paid，该修正对存量无影响。
  const paidOrders = orders.filter((order) => order.status === 'paid');
  // 汇总金额直接使用数据库分值，不再做分→元转换；前端统一消费分
  const totalAmount = paidOrders.reduce((sum, order) => sum + order.amount, 0);
  return {
    orderCount: paidOrders.length,
    totalAmount,
  };
}

export function mapOrder(
  order: StoreMembershipOrderRecord,
): PlatformMembershipOrderResponseDto {
  return {
    id: String(order.id),
    planId: order.planId,
    planName: order.planName,
    amount: order.amount,
    pointsUsed: order.pointsUsed,
    beansUsed: order.beansUsed,
    status: order.status,
    createdAt: order.createdAt.getTime(),
    ...(order.paymentChannel === 'wechat' && order.paymentOrderId
      ? { wxOrderId: order.paymentOrderId }
      : {}),
  };
}

/**
 * 积分概览：直接吃聚合后的累计获得 / 消耗，避免为了两个数字拉全量流水。
 * 分页接口（开发者跨商家视图）走这里，门店视图仍复用 {@link buildPointsOverview}。
 */
export function buildPointsOverviewFromTotals(
  availablePoints: number,
  totalEarned: number,
  totalSpent: number,
  pointsRate: number = POINTS_RATE,
): PlatformMembershipPointsLogsResponseDto['overview'] {
  // 可抵扣金额（分）：⌊积分 / 比率⌋ × 100（1积分=1分，100积分=1元=100分）
  // 使用 Money 链路保证金额精度
  const deductibleAmount = Money.fromDbCents(
    new Decimal(availablePoints).div(pointsRate).floor().mul(100).toNumber(),
  ).toDbCents();
  const canUsePoints = availablePoints >= pointsRate;

  return {
    availablePoints,
    totalEarned,
    totalSpent,
    deductibleAmount,
    canUsePoints,
  };
}

export function buildPointsOverview(
  availablePoints: number,
  logs: StoreMembershipPointsLogRecord[],
  pointsRate: number = POINTS_RATE,
): PlatformMembershipPointsLogsResponseDto['overview'] {
  const totalEarned = logs.reduce(
    (sum, log) =>
      log.changeType === 'increase' ? sum + log.changeAmount : sum,
    0,
  );
  const totalSpent = logs.reduce(
    (sum, log) =>
      log.changeType === 'decrease' ? sum + log.changeAmount : sum,
    0,
  );

  return buildPointsOverviewFromTotals(
    availablePoints,
    totalEarned,
    totalSpent,
    pointsRate,
  );
}

export function mapPointsLog(
  log: StoreMembershipPointsLogRecord,
): PlatformMembershipPointsLogDto {
  const signedAmount =
    log.changeType === 'decrease' ? -log.changeAmount : log.changeAmount;
  return {
    id: `pts-${log.id}`,
    amount: signedAmount,
    type: resolvePointsType(log),
    source: log.source,
    description: log.description,
    createdAt: log.createdAt.getTime(),
    ...(log.expireAt ? { expireAt: log.expireAt.getTime() } : {}),
  };
}

export function buildBeanOverview(
  partner: ApprovedPartnerLike | null,
  pendingBeansOverride?: number,
): PlatformMembershipBeanLogsResponseDto['overview'] {
  const beanBalance = partner?.beanBalance ?? 0;
  const totalEarnedBeans = partner?.totalEarnedBeans ?? 0;
  const totalWithdrawnBeans = partner?.totalWithdrawnBeans ?? 0;

  // 商家端「待结算」由 withdrawals 域按处理中提现记录聚合后传入：
  // 提现申请会同步扣 beanBalance、加 totalWithdrawnBeans，下面的恒等式恒不变，
  // 无法反映处理中金额。未传入时保留开发者跨商家视图的历史口径。
  const pendingBeans =
    pendingBeansOverride ??
    Math.max(0, totalEarnedBeans - totalWithdrawnBeans - beanBalance);

  return {
    beanBalance,
    totalEarnedBeans,
    totalWithdrawnBeans,
    pendingBeans,
  };
}

export function mapBeanLog(
  log: StorePartnerBeanLogRecord,
): PlatformMembershipBeanLogDto {
  return {
    id: `bean-${log.id}`,
    amount: log.changeAmount,
    type: resolveBeanType(log),
    source: log.source,
    description: log.description,
    ...(log.relatedPromoRecordId
      ? { relatedPromoId: `promo-${log.relatedPromoRecordId}` }
      : {}),
    ...(log.relatedPlanType ? { relatedPlanType: log.relatedPlanType } : {}),
    ...(log.relatedUser ? { relatedUser: log.relatedUser } : {}),
    createdAt: log.createdAt.getTime(),
  };
}

export function resolvePointsType(
  log: StoreMembershipPointsLogRecord,
): PointsTypeValue {
  if (log.source === 'expire') {
    return 'expire';
  }

  return log.changeType === 'increase' ? 'earn' : 'spend';
}

export function resolveBeanType(log: StorePartnerBeanLogRecord): BeanTypeValue {
  if (log.source === 'withdrawal') {
    return 'withdraw';
  }

  return log.changeAmount >= 0 ? 'earn' : 'spend';
}

export function generateWechatOrderId(storeId: number, now: Date): string {
  return `WX${storeId}${now.getTime()}`;
}

export function requireApprovedPartnerOrNull(
  partner: StorePartnerRecord | null,
): StorePartnerRecord | null {
  if (!partner || partner.status !== 'approved') {
    return null;
  }

  return partner;
}

export function allocateBeansAcrossPartners(
  partners: StorePartnerRecord[],
  requestedBeans: number,
): Array<{ partnerId: number; beans: number }> {
  if (requestedBeans <= 0) {
    return [];
  }

  let remainingBeans = requestedBeans;
  const allocations: Array<{ partnerId: number; beans: number }> = [];

  for (const partner of partners) {
    if (partner.status !== 'approved' || partner.beanBalance <= 0) {
      continue;
    }

    const beans = Math.min(partner.beanBalance, remainingBeans);
    if (beans <= 0) {
      continue;
    }

    allocations.push({ partnerId: partner.id, beans });
    remainingBeans -= beans;

    if (remainingBeans === 0) {
      break;
    }
  }

  if (remainingBeans > 0) {
    throw new ConflictException('当前无可抵扣纯利豆');
  }

  return allocations;
}

export function calcPreviewResult(
  params: Parameters<typeof calcMemberPlanPayment>[0],
): {
  beanDeductAmount: number;
  actualBeansUsed: number;
  priceAfterBeans: number;
  pointsDeductAmount: number;
  actualPointsUsed: number;
  finalAmount: number;
  maxBeanDeductAmount: number;
  maxPointsDeductAmount: number;
  canUsePoints: boolean;
  canUseBeans: boolean;
} {
  const {
    planPrice,
    availablePoints,
    availableBeans,
    pointsRate = POINTS_RATE,
    pointsDeductLimitRate = POINTS_DEDUCT_LIMIT,
    beanDeductRate = BEAN_DEDUCT_RATE,
    beanDeductLimitRate = BEAN_DEDUCT_LIMIT,
  } = params;

  // 入口断言：planPrice 必须是整数分，全链路使用 Money 对象
  const planPriceMoney = Money.fromDbCents(planPrice);

  // 抵扣金额必须能按整数纯利豆精确兑现：上限按兑换率向下取整，避免展示额度大于实际扣豆金额
  const maxBeanCapFen = planPriceMoney
    .multiply(beanDeductLimitRate)
    .toDbCents();
  const maxBeanDeductFen =
    Math.floor(maxBeanCapFen / beanDeductRate) * beanDeductRate;
  const canUseBeans = availableBeans >= 1;
  const canUsePoints = availablePoints >= pointsRate;

  // 复用 calcMemberPlanPayment 得到实际抵扣明细
  const payment = calcMemberPlanPayment(params);
  // 积分上限以「豆后价格」为基数，与实际扣减口径保持一致
  const maxPointsDeductAmount = Money.min(
    Money.fromDbCents(payment.priceAfterBeans).multiply(pointsDeductLimitRate),
    Money.fromDbCents(
      new Decimal(availablePoints).div(pointsRate).floor().mul(100).toNumber(),
    ),
  );

  return {
    ...payment,
    maxBeanDeductAmount: maxBeanDeductFen,
    maxPointsDeductAmount: maxPointsDeductAmount.toDbCents(),
    canUsePoints,
    canUseBeans,
  };
}

export function calcMemberPlanPayment(params: {
  planPrice: number;
  requestedPoints: number;
  availablePoints: number;
  requestedBeans: number;
  availableBeans: number;
  pointsRate?: number;
  pointsDeductLimitRate?: number;
  beanDeductRate?: number;
  beanDeductLimitRate?: number;
}): PaymentCalculationResult {
  const {
    requestedPoints,
    availablePoints,
    requestedBeans,
    availableBeans,
    pointsRate = POINTS_RATE,
    pointsDeductLimitRate = POINTS_DEDUCT_LIMIT,
    beanDeductRate = BEAN_DEDUCT_RATE,
    beanDeductLimitRate = BEAN_DEDUCT_LIMIT,
  } = params;

  // 入口断言：planPrice 必须是整数分，全链路使用 Money 对象
  const planPriceMoney = Money.fromDbCents(params.planPrice);

  // ── 纯利豆抵扣计算 ────────────────────────────────────────────
  // 最大可抵扣金额 = 套餐原价 × 抵扣上限比例，并按兑换率向下取整到整数豆
  const maxBeanDeductFen = planPriceMoney
    .multiply(beanDeductLimitRate)
    .toDbCents();
  const maxBeansByPriceLimit = Math.floor(maxBeanDeductFen / beanDeductRate);
  // 实际消耗纯利豆 = min(请求豆数, 可用豆数, 价格上限可兑豆数)，抵扣金额由整数豆精确反推
  const requestedBeanUnits = Math.max(
    0,
    new Decimal(requestedBeans).floor().toNumber(),
  );
  const availableBeanUnits = Math.max(
    0,
    new Decimal(availableBeans).floor().toNumber(),
  );
  const actualBeansUsed = Math.min(
    requestedBeanUnits,
    availableBeanUnits,
    Math.max(0, maxBeansByPriceLimit),
  );
  const beanDeductAmount = Money.fromDbCents(
    new Decimal(actualBeansUsed).mul(beanDeductRate).toNumber(),
  );

  // ── 积分抵扣计算 ──────────────────────────────────────────────
  const priceAfterBeans =
    planPriceMoney.subtractClampedToZero(beanDeductAmount);
  // 最大积分抵扣金额 = 豆后价格 × 积分抵扣上限比例（向下取整到分）
  const maxPointsDeductAmount = priceAfterBeans.multiply(pointsDeductLimitRate);
  // 请求的积分抵扣 = ⌊请求积分数 / 比率⌋ × 100（向下取整到元转分）
  const requestedPointsDeduct = Money.fromDbCents(
    new Decimal(requestedPoints).div(pointsRate).floor().mul(100).toNumber(),
  );
  // 可用积分抵扣 = ⌊可用积分数 / 比率⌋ × 100
  const availablePointsDeduct = Money.fromDbCents(
    new Decimal(availablePoints).div(pointsRate).floor().mul(100).toNumber(),
  );
  const pointsDeductAmount = Money.max(
    Money.zero(),
    Money.min(
      Money.min(requestedPointsDeduct, availablePointsDeduct),
      maxPointsDeductAmount,
    ),
  );
  // 实际消耗积分 = 抵扣金额(分) / 100 × 比率
  const actualPointsUsed = new Decimal(pointsDeductAmount.toDbCents())
    .div(100)
    .mul(pointsRate)
    .toNumber();
  // 最终应付 = 豆后价格 - 积分抵扣额，下限为零
  const finalAmount = priceAfterBeans.subtractClampedToZero(pointsDeductAmount);

  // 出口断言：所有金额字段必须是整数分
  return {
    beanDeductAmount: beanDeductAmount.toDbCents(),
    actualBeansUsed,
    priceAfterBeans: priceAfterBeans.toDbCents(),
    pointsDeductAmount: pointsDeductAmount.toDbCents(),
    actualPointsUsed,
    finalAmount: finalAmount.toDbCents(),
  };
}
