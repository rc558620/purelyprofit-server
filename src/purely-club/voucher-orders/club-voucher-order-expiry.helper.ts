// 团购券订单有效期辅助：区分顾客确认（verifyAt）与店员履约（usedAt/usedSessionId/usedScanOrderId），
// 统一「未履约券到期转 expired」的库内翻转条件、读路径派生口径与过期筛选条件
import type { Prisma } from '@prisma/client';

/** 券履约相关字段（仅用于判断是否完成履约） */
export interface VoucherOrderFulfillmentState {
  /** 顾客端立即核销时间 */
  verifyAt?: Date | null;
  /** 店员核销/开台绑定时间 */
  usedAt?: Date | null;
  /** 空间开台会话 ID */
  usedSessionId?: number | null;
  /** 餐饮扫码点餐单 ID */
  usedScanOrderId?: number | null;
  /** 券用途：仅餐饮固定套餐券参与「顾客确认未履约」过期翻转 */
  usage?: string | null;
}

/**
 * 顾客端已确认核销、但店员尚未完成履约的 used 券：
 * verifyAt 非空且未绑定开台会话 / 扫码点餐单（usedAt 由履约链路写入）。
 */
export const isUnfulfilledUserVerified = (
  order: VoucherOrderFulfillmentState,
): boolean =>
  order.verifyAt != null &&
  order.usedAt == null &&
  order.usedSessionId == null &&
  order.usedScanOrderId == null;

/**
 * 可翻转过期的订单条件（定时任务与商家列表惰性过期共用）：
 * - pending 已过有效期；
 * - used 且仅顾客确认、店员未履约的订单已过有效期；
 * - refund_no 非空（退款占位中）不得翻转：退款落账只接受 pending/used。
 */
export const buildOverdueVoucherOrderWhere = (
  now: Date,
): Prisma.ClubVoucherOrderWhereInput => ({
  expiresAt: { lt: now },
  refundNo: null,
  OR: [
    { status: 'pending' },
    {
      status: 'used',
      usage: 'scan_ordering',
      verifyAt: { not: null },
      usedAt: null,
      usedSessionId: null,
      usedScanOrderId: null,
    },
  ],
});

/** 展示态是否应派生为 expired（与过期任务同口径：pending 或未履约的顾客确认券） */
export const isVoucherOverdue = (
  status: string,
  expiresAt: Date | null,
  now: Date,
  fulfillment: VoucherOrderFulfillmentState = {},
): boolean => {
  if (expiresAt === null || expiresAt >= now) return false;
  if (status === 'pending') return true;
  return (
    status === 'used' &&
    fulfillment.usage === 'scan_ordering' &&
    isUnfulfilledUserVerified(fulfillment)
  );
};
