// 售卡订单本地超时关单 writer：仅在已确认微信侧全部预下单不可支付后调用
//
// 注意：业务层禁止直接调用本函数做惰性关单，必须经 ClubCardOrderExpirationService
// 先关闭全部微信尝试单号（处理 ORDERPAID / 关单结果未知）后再走这里的条件更新。
// 用户在微信收银台点关闭后，前端只提示失败，订单仍是 unpaid；
// 既没有取消接口，也没有定时关单任务，于是弃单永久滞留在「待支付」列表里，
// 商家看到的是一个永远不会成交的待办。
//
// 为什么不能一到过期就关：expiresAt 只是本地「待支付窗口」，不代表微信侧一定没付款。
// 用户可能在窗口边缘完成支付而微信回调尚未到达，此时若已关单，
// 落账闸门会因 status !== unpaid 而拒绝，变成「钱收了、卡没发」需要人工退款。
// 因此只关闭「过期后又过了宽限期」的订单，给支付回调留足对账时间。
import type { Prisma } from '@prisma/client';

/**
 * 关单宽限期（分钟）。
 *
 * 语义：订单过期后再等这么久仍未支付才关单。
 * 取 30 分钟的理由：微信支付回调通常在秒级到达，少数延迟也在分钟级；
 * 30 分钟足以覆盖回调重投与人工核对窗口，同时不至于让弃单长期占位。
 */
export const MEMBER_CARD_ORDER_CLOSE_GRACE_MINUTES = 30;

/** 关单范围：必须指定门店或订单，避免误扫全表 */
export interface CloseExpiredUnpaidOrdersParams {
  /** 限定门店（商家端列表使用） */
  storeId?: number;
  /** 限定单笔订单（C 端查单使用） */
  orderId?: number;
  /** 判定基准时间 */
  now: Date;
}

/** 支持 updateMany 的最小客户端契约（PrismaService 与事务客户端都满足） */
type OrderStatusUpdater = Pick<Prisma.TransactionClient, 'memberCardOrder'>;

/**
 * 把范围内「已过期且超过宽限期」的未支付订单置为 closed。
 *
 * - 幂等：条件更新只命中仍为 unpaid 的过期单据，重复调用不会重复变更；
 * - 并发安全：多个请求同时关单只有一方影响行数非 0，不会产生额外副作用；
 * - 返回本次真实关闭的条数，供调用方决定是否记日志 / 重读。
 */
export async function closeExpiredUnpaidOrders(
  client: OrderStatusUpdater,
  params: CloseExpiredUnpaidOrdersParams,
): Promise<number> {
  if (params.storeId === undefined && params.orderId === undefined) {
    throw new Error('closeExpiredUnpaidOrders 必须指定 storeId 或 orderId');
  }

  const cutoff = new Date(
    params.now.getTime() - MEMBER_CARD_ORDER_CLOSE_GRACE_MINUTES * 60_000,
  );

  const result = await client.memberCardOrder.updateMany({
    where: {
      status: 'unpaid',
      // expiresAt 为 null 的历史单据无法判断是否过期，保守不关
      expiresAt: { lt: cutoff },
      ...(params.storeId === undefined ? {} : { storeId: params.storeId }),
      ...(params.orderId === undefined ? {} : { id: params.orderId }),
    },
    data: { status: 'closed' },
  });

  return result.count;
}
