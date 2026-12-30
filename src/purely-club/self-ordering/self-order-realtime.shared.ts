// 自助订单实时状态推送的唯一口径：进度只看 settledAt（null=已入账，非空=已结账）
import type { Prisma } from '@prisma/client';
import type { SelfOrderStatusChangedPayload } from '../scan-ordering/scan-ordering-realtime.types';

/** 实时状态推送的字段白名单（只取轻量状态列，不拉明细） */
export const SELF_ORDER_STATUS_REALTIME_SELECT = {
  storeId: true,
  id: true,
  orderNo: true,
  sessionId: true,
  spaceId: true,
  paymentStatus: true,
  settledAt: true,
  version: true,
} as const satisfies Prisma.SelfOrderSelect;

type SelfOrderStatusRealtimeRow = Prisma.SelfOrderGetPayload<{
  select: typeof SELF_ORDER_STATUS_REALTIME_SELECT;
}>;

/** 组装 self_order.status_changed 轻量载荷：客户端凭 version 单调合并 settledAt */
export const buildSelfOrderStatusRealtimePayload = (
  order: SelfOrderStatusRealtimeRow,
): SelfOrderStatusChangedPayload => ({
  storeId: order.storeId,
  orderId: order.id,
  orderNo: order.orderNo,
  sessionId: order.sessionId,
  spaceId: order.spaceId,
  paymentStatus: order.paymentStatus,
  settledAt: order.settledAt?.toISOString() ?? null,
  version: order.version,
});
