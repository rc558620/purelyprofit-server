// 商家端「新订单」实时事件：只在 C 端支付成功后发布。
//
// 背景：扫码点餐建单落库时订单是 pending_payment（商家不可见、不可操作），
// 因此 order.created 不能在建单后立刻发：
// - 商家端会插入一张「待支付」卡片，且接单/拒单在后端只接受 pending_acceptance（必然 409）；
// - 全局新订单弹窗与语音播报会在顾客还没付款时就打扰商家。
// 现在统一在支付成功落账后发布，payload 直接是已支付状态；
// C 端不消费该事件（它靠 HTTP 响应与 order.status_changed 收敛），因此不受影响。
import { Logger } from '@nestjs/common';
import type { PrismaService } from '../../prisma/prisma.service';
import type { ScanOrderingRealtimeService } from './scan-ordering-realtime.service';

/** 发布已支付新订单事件所需依赖。 */
export interface PaidOrderNoticeDeps {
  prisma: PrismaService;
  realtimeService: ScanOrderingRealtimeService;
}

/** 桌台位置快照（与建单通知同口径：区域 · 类型 · 桌位）。 */
interface TableLocationSnapshot {
  name: string;
  area: { name: string } | null;
  type: { name: string } | null;
}

const logger = new Logger('ScanOrderingPaidOrderNotice');

/** 位置展示串：区域 · 类型 · 桌位（如「1楼 · 大厅 · A01」），缺失项自动省略。 */
const resolveLocationLabel = (
  table: TableLocationSnapshot | null,
): string | null => {
  if (!table) return null;
  return (
    [table.area?.name, table.type?.name, table.name]
      .filter((value): value is string => Boolean(value?.trim()))
      .join(' · ') || null
  );
};

/**
 * 支付成功后广播 order.created（商家端新订单通知 + 列表插入卡片）。
 *
 * 不抛异常：调用方处于支付落账链路，通知失败不能影响支付结果，
 * 商家端仍可通过列表刷新与 order.status_changed 收敛。
 */
export async function publishPaidOrderCreated(
  deps: PaidOrderNoticeDeps,
  orderId: number,
): Promise<void> {
  try {
    const order = await deps.prisma.scanOrders.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        storeId: true,
        sessionId: true,
        version: true,
        orderNo: true,
        status: true,
        paymentStatus: true,
        fulfillmentStatus: true,
        paidAmount: true,
        remark: true,
        createdAt: true,
        items: {
          orderBy: { sortOrder: 'asc' },
          select: { productNameSnapshot: true, quantity: true },
        },
        table: {
          select: {
            name: true,
            area: { select: { name: true } },
            type: { select: { name: true } },
          },
        },
      },
    });
    // 只对真正已支付的订单发通知：退款中/已退款等状态不属于「新订单」
    if (!order || order.paymentStatus !== 'paid') return;

    deps.realtimeService.publishOrderCreated({
      storeId: order.storeId,
      orderId: order.id,
      sessionId: order.sessionId,
      version: order.version,
      status: order.status,
      paymentStatus: order.paymentStatus,
      fulfillmentStatus: order.fulfillmentStatus,
      orderNo: order.orderNo,
      tableName: order.table?.name ?? null,
      locationLabel: resolveLocationLabel(order.table),
      items: order.items.map((item) => ({
        productName: item.productNameSnapshot,
        quantity: item.quantity,
      })),
      amountFen: order.paidAmount,
      remark: order.remark?.trim() || null,
      createdAt: order.createdAt.toISOString(),
    });
  } catch (error: unknown) {
    logger.error(
      `支付成功后发布 order.created 失败 orderId=${orderId}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}
