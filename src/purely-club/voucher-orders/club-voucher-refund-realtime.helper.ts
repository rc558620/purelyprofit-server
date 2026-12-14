// 退款实时广播：用户退款、商家拒绝、中断补偿、微信退款通知、占位释放五条链路共用
//
// 抽成无状态函数的原因：广播字段口径一旦分叉，商家端列表与 C 端详情会出现
// 「一边已退款、一边待接单」的假实时。所有链路只允许调用这里。
import type { ScanOrderingRealtimeService } from '../scan-ordering/scan-ordering-realtime.service';

/** 广播所需的最小订单快照（一律取自落库后的回读值） */
export interface RefundedOrderBroadcastSnapshot {
  orderNo: string;
  voucherCode: string | null;
  refundAt: Date | null;
}

/** 事务提交后广播 `voucher_order.status_changed(refunded)` */
export function publishVoucherRefunded(
  realtimeService: ScanOrderingRealtimeService,
  storeId: number,
  snapshot: RefundedOrderBroadcastSnapshot,
): void {
  realtimeService.publishVoucherOrderStatusChanged({
    storeId,
    orderNo: snapshot.orderNo,
    voucherCode: snapshot.voucherCode ?? '',
    status: 'refunded',
    refundAt: (snapshot.refundAt ?? new Date()).toISOString(),
  });
}

/** 占位写入 / 释放时广播所需的最小订单快照（取自订单行，不依赖具体调用方） */
export interface RefundStateBroadcastOrder {
  storeId: number;
  orderNo: string;
  voucherCode: string | null;
}

/**
 * 广播 `voucher_order.status_changed`：退款占位的写入（refunding）与释放（pending / used）。
 *
 * 占位写入与释放都不会改变 status 字段：只写 refund_no 不广播，
 * 商家端会一直停在「未确认」且按钮可点，C 端详情会一直显示「退款处理中」，
 * 直到用户手动重新取数。因此占位链路的状态广播必须与落库同源。
 */
export function publishVoucherRefundStateChanged(
  realtimeService: ScanOrderingRealtimeService,
  order: RefundStateBroadcastOrder,
  status: 'refunding' | 'pending' | 'used',
): void {
  realtimeService.publishVoucherOrderStatusChanged({
    storeId: order.storeId,
    orderNo: order.orderNo,
    voucherCode: order.voucherCode ?? '',
    status,
  });
}

/** 占位释放所需的最小订单快照（取自释放前的订单行） */
export interface RefundSlotReleasedBroadcastSnapshot {
  orderNo: string;
  voucherCode: string | null;
  /** 释放后券回到的状态：pending（待使用）或 used（已核销未开台） */
  status: 'pending' | 'used';
}

/**
 * 事务提交后广播 `voucher_order.status_changed(pending|used)`：退款占位已释放。
 *
 * 只清 `refund_no` 不广播，商家端列表与 C 端详情会一直显示「退款处理中」，
 * 已打开的页面还会继续隐藏确认/拒绝按钮，直到用户手动重新取数。
 */
export function publishVoucherRefundSlotReleased(
  realtimeService: ScanOrderingRealtimeService,
  storeId: number,
  snapshot: RefundSlotReleasedBroadcastSnapshot,
): void {
  publishVoucherRefundStateChanged(
    realtimeService,
    {
      storeId,
      orderNo: snapshot.orderNo,
      voucherCode: snapshot.voucherCode,
    },
    snapshot.status,
  );
}
