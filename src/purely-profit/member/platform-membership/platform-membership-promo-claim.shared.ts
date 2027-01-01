import type { PlatformMembershipPlanId } from './dto/platform-membership-query.dto';
import type { PrismaExecutor } from './platform-membership.types';

/** 推广记录认领成交所需的最小快照字段。 */
export interface PromoClaimSnapshot {
  id: number;
  partnerId: number | null;
}

/** 在事务内原子认领一笔推广首充成交的参数。 */
export interface PromoClaimParams {
  /** 被置为首充成交的会员订单 ID（promo.paid_order_id 唯一约束兜底防重） */
  orderId: number;
  /** 首笔实付现金金额（分） */
  amount: number;
  /** 订单真实支付完成时间（写入 chargedAt，保证活动窗口按支付时间归属） */
  paidAt: Date;
  planId: PlatformMembershipPlanId;
  /** 邀请方当前生效合伙人；null 表示仅记录成交事实、不发佣金豆 */
  partnerId: number | null;
  rewardBeans: number;
}

/** 实时链路传入的原始奖励入参（成交事实以数据库订单复核结果为准）。 */
export interface LoadQualifiedPromoDealInput {
  orderId: number;
  amount: number;
  paidAt: Date;
  planId: PlatformMembershipPlanId;
}

/** 复核通过的已支付真实充值成交事实。 */
export interface QualifiedPromoDeal {
  orderId: number;
  amount: number;
  paidAt: Date;
  planId: PlatformMembershipPlanId;
}

/** 判断是否为数据库唯一约束冲突（P2002），用于并发抢占订单时优雅退化为跳过。 */
export const isUniqueConstraintConflict = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  (error as { code?: unknown }).code === 'P2002';

/**
 * 复核会员订单是否为「已支付的真实付费单」：
 * - status 必须为 paid，成交时间、金额、套餐优先取订单库内权威值；
 * - 关联平台支付单为 payMode='test' 时视为测试支付，返回 null 不计入推广成交与活动榜单；
 * - 历史遗留无支付单号的微信订单允许放行，避免误杀迁移前真实成交。
 */
export const loadQualifiedPromoDeal = async (
  prisma: PrismaExecutor,
  input: LoadQualifiedPromoDealInput,
): Promise<QualifiedPromoDeal | null> => {
  const order = await prisma.storeMembershipOrder.findUnique({
    where: { id: input.orderId },
    select: {
      id: true,
      status: true,
      amount: true,
      planId: true,
      paymentOrderId: true,
      paidAt: true,
    },
  });
  if (!order) {
    return {
      orderId: input.orderId,
      amount: input.amount,
      paidAt: input.paidAt,
      planId: input.planId,
    };
  }
  if (order.status !== 'paid') return null;

  if (order.paymentOrderId) {
    const paymentOrder = await prisma.platformPaymentOrder.findUnique({
      where: { orderNo: order.paymentOrderId },
      select: { payMode: true },
    });
    if (paymentOrder?.payMode === 'test') return null;
  }

  return {
    orderId: order.id,
    amount: order.amount,
    paidAt: order.paidAt ?? input.paidAt,
    planId: order.planId as PlatformMembershipPlanId,
  };
};

/**
 * 在事务内原子认领推广成交：置位 hasCharged 并绑定唯一 paidOrderId。
 * 调用方负责在同一事务内随后发豆（仅当 partnerId 非空且 rewardBeans > 0 时）；
 * 若返回 false，调用方必须立即跳过发豆，保证「一笔订单只认领一次、最多一个推广人得豆」。
 */
export const claimPromoDealInTx = async (
  tx: PrismaExecutor,
  promo: PromoClaimSnapshot,
  params: PromoClaimParams,
): Promise<boolean> => {
  const updateResult = await tx.storeMembershipPromoRecord.updateMany({
    where: { id: promo.id, hasCharged: false },
    data: {
      hasCharged: true,
      chargedAmount: params.amount,
      chargedAt: params.paidAt,
      chargedPlan: params.planId,
      rewardBeans: params.rewardBeans,
      paidOrderId: params.orderId,
      ...(params.partnerId !== null && promo.partnerId !== params.partnerId
        ? { partnerId: params.partnerId }
        : {}),
    },
  });
  return updateResult.count > 0;
};
