// 自助下单订单行 → 响应结构映射
//
// 契约约定：支付成功才入房账并对列表可见；页面进度只看 settledAt（null=已入账，非空=已结账）。
import type { Prisma } from '@prisma/client';

/** C 端与 B 端自助订单共用查询投影：白名单只取契约字段，规格与图片快照一并带出 */
export const SELF_ORDER_LIST_SELECT = {
  id: true,
  orderNo: true,
  storeId: true,
  sessionId: true,
  spaceId: true,
  remark: true,
  itemTotalAmount: true,
  payableAmount: true,
  paymentStatus: true,
  version: true,
  paidAt: true,
  settledAt: true,
  createdAt: true,
  items: {
    orderBy: { id: 'asc' as const },
    select: {
      id: true,
      productId: true,
      productName: true,
      categoryName: true,
      imageUrl: true,
      salePrice: true,
      quantity: true,
      specSignature: true,
      specs: {
        orderBy: { id: 'asc' as const },
        select: { specOptionNameSnapshot: true },
      },
    },
  },
} as const satisfies Prisma.SelfOrderSelect;

/** 投影对应的订单行类型（避免手工维护 interface 与 select 漂移） */
export type SelfOrderResponseRow = Prisma.SelfOrderGetPayload<{
  select: typeof SELF_ORDER_LIST_SELECT;
}>;

/**
 * 订单行 → 对外响应（金额单位为分，时间统一 ISO 字符串）。
 * spaceName 可选：传了空间标签才写入响应（B 端列表与 C 端 my-orders 会批量查空间名传入）。
 */
export function toSelfOrderResponse(
  order: SelfOrderResponseRow,
  spaceName?: string,
): Record<string, unknown> {
  return {
    id: order.id,
    orderNo: order.orderNo,
    storeId: order.storeId,
    sessionId: order.sessionId,
    spaceId: order.spaceId,
    ...(spaceName !== undefined ? { spaceName } : {}),
    remark: order.remark,
    itemTotalAmount: order.itemTotalAmount,
    payableAmount: order.payableAmount,
    paymentStatus: order.paymentStatus,
    version: order.version,
    paidAt: order.paidAt?.toISOString() ?? null,
    settledAt: order.settledAt?.toISOString() ?? null,
    createdAt: order.createdAt.toISOString(),
    items: order.items.map((item) => ({
      id: item.id,
      productId: item.productId,
      productName: item.productName,
      categoryName: item.categoryName,
      imageUrl: item.imageUrl ?? null,
      salePrice: item.salePrice,
      quantity: item.quantity,
      lineTotalAmount: item.salePrice * item.quantity,
      specSignature: item.specSignature ?? null,
      specNames: (item.specs ?? []).map((spec) => spec.specOptionNameSnapshot),
    })),
  };
}

/** 幂等记录中回放所需的字段（快照是落库时的响应体） */
export interface SelfOrderIdempotencyRecord {
  status: string;
  responseSnapshot: Prisma.JsonValue | null;
  requestHash?: string | null;
}
