/**
 * 扫码点餐实时事件分发：Redis 消息 → Socket.IO 各业务房间 + 原生订阅者。
 * 与 `scan-ordering-realtime.service.ts` 分离，避免服务文件超过 400 行。
 */
import type { Logger } from '@nestjs/common';
import type { Namespace } from 'socket.io';
import {
  buildOrderRoom,
  buildSelfOrderingStoreRoom,
  buildSessionRoom,
  buildSpaceStoreRoom,
  buildStoreRoom,
  buildVoucherOrderRoom,
  buildVoucherOrderStoreRoom,
  isSelfOrderEvent,
  isSpaceSessionEvent,
  isVoucherOrderEvent,
  readNonEmptyString,
  readPositiveInt,
} from './scan-ordering-realtime.shared';
import type {
  RealtimeEvent,
  RealtimeMessage,
} from './scan-ordering-realtime.types';

export interface RealtimeDispatchDeps {
  waitForAdapterReady: () => Promise<void>;
  getNamespace: () => Namespace | null;
  logger: Logger;
  onNativeOrderEvent: (orderId: number, message: unknown) => void;
  onNativeVoucherOrderEvent: (orderNo: string, message: unknown) => void;
}

interface VoucherDispatchParams {
  event: RealtimeEvent;
  payload: Record<string, unknown>;
  orderNo: string;
  namespace: Namespace | null;
  deps: RealtimeDispatchDeps;
}

export const dispatchRealtimeMessage = async (
  message: RealtimeMessage,
  deps: RealtimeDispatchDeps,
): Promise<void> => {
  await deps.waitForAdapterReady();
  const { event, payload } = message;
  const storeId = readPositiveInt(payload.storeId);
  const orderId = readPositiveInt(payload.orderId);
  const sessionId = readPositiveInt(payload.sessionId);
  const namespace = deps.getNamespace();

  if (event === 'order.created') {
    deps.logger.debug(
      `分发 order.created: storeId=${String(storeId)}, orderId=${String(orderId)}, namespaceReady=${Boolean(namespace)}, pid=${process.pid}`,
    );
  }
  // 空间会话结账完成：只发往空间管理门店房间。
  // 空间会话 ID 与扫码点餐会话 ID 是两套序列，不能落到 session 房间，
  // 否则同号的点餐会话会收到无关的结账事件。
  if (isSpaceSessionEvent(event)) {
    if (storeId) {
      namespace?.to(buildSpaceStoreRoom(storeId)).local.emit(event, payload);
    }
    return;
  }

  if (storeId)
    namespace?.to(buildStoreRoom(storeId)).local.emit(event, payload);
  if (event === 'order.status_changed' && orderId) {
    namespace?.to(buildOrderRoom(orderId)).local.emit(event, payload);
    deps.onNativeOrderEvent(orderId, { type: event, payload });
  }
  if (isVoucherOrderEvent(event)) {
    const orderNo = readNonEmptyString(payload.orderNo);
    if (orderNo) {
      dispatchVoucherOrderEvent({ event, payload, orderNo, namespace, deps });
    }
  }
  if (isSelfOrderEvent(event)) {
    // 商家端订阅 self-ordering-store 房间（校验 self-ordering 权限）：
    // created → 右下角弹窗 + 语音；status_changed → 列表/角标刷新
    if (storeId) {
      namespace
        ?.to(buildSelfOrderingStoreRoom(storeId))
        .local.emit(event, payload);
    }
    // 自助下单的 sessionId 是 space_session ID，与扫码点餐会话是两套序列：
    // 不向 session 房间广播，避免跨门店同号会话收到无关事件（顾客端不订阅该房间）
  } else if (sessionId) {
    namespace?.to(buildSessionRoom(sessionId)).local.emit(event, payload);
  }
};

const dispatchVoucherOrderEvent = (params: VoucherDispatchParams): void => {
  const { event, payload, orderNo, namespace, deps } = params;
  const storeId = readPositiveInt(payload.storeId);
  // 商家端订阅 voucher-store 房间（校验 space:view）：created（新订单通知）/
  // confirmed（列表刷新）/ status_changed（退款后列表刷新）
  //
  // customerOnly 用于「商家端已经知道、只有 C 端需要回源」的场景（如落账补发
  // status_changed）：跳过门店房间，避免商家端为同一笔新单打两次列表接口。
  if (storeId && payload.customerOnly !== true) {
    namespace
      ?.to(buildVoucherOrderStoreRoom(storeId))
      .local.emit(event, payload);
  }
  if (event === 'voucher_order.status_changed') {
    // 用户端订阅 voucher-order 房间 + native 订阅者：订单详情自动刷新
    namespace?.to(buildVoucherOrderRoom(orderNo)).local.emit(event, payload);
    deps.onNativeVoucherOrderEvent(orderNo, { type: event, payload });
  }
};
