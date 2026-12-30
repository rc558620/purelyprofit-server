/**
 * 扫码点餐实时事件分发：Redis 消息 → Socket.IO 各业务房间 + 原生订阅者。
 * 与 `scan-ordering-realtime.service.ts` 分离，避免服务文件超过 400 行。
 *
 * 多房间合并说明：同一事件的所有目标房间先收集到 Set 去重，再用一次
 * `namespace.to(rooms).local.emit(event, payload)` 发出。Socket.IO adapter
 * 内部按 socket id Set 去重，同一 socket 即使同时属于 store / order / session
 * 多个重叠房间，同一事件也只收到 1 次。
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
  onNativeSelfOrderEvent?: (orderNo: string, message: unknown) => void;
}

interface TargetRoomCollectParams {
  event: RealtimeEvent;
  payload: Record<string, unknown>;
  storeId: number | null;
  orderId: number | null;
  sessionId: number | null;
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
  const orderNo = readNonEmptyString(payload.orderNo);
  const namespace = deps.getNamespace();

  const targetRooms = collectTargetRooms({
    event,
    payload,
    storeId,
    orderId,
    sessionId,
  });
  if (targetRooms.size > 0) {
    namespace?.to(Array.from(targetRooms)).local.emit(event, payload);
  }

  // 原生 WS 订阅者不走 Socket.IO 房间，触发条件与参数保持原契约不变
  if (event === 'order.status_changed' && orderId) {
    deps.onNativeOrderEvent(orderId, { type: event, payload });
  }
  if (event === 'voucher_order.status_changed' && orderNo) {
    deps.onNativeVoucherOrderEvent(orderNo, { type: event, payload });
  }
  if (event === 'self_order.status_changed' && orderNo) {
    deps.onNativeSelfOrderEvent?.(orderNo, { type: event, payload });
  }
};

/**
 * 严格保持各业务房间隔离规则：
 * - 空间会话事件只进 space-store（绝不进 store / session）；
 * - 自助下单事件进 store + self-ordering-store（绝不进 session）；
 * - voucher 事件仍进 store，且 customerOnly !== true 才进 voucher-store。
 */
const collectTargetRooms = (params: TargetRoomCollectParams): Set<string> => {
  const { event, payload, storeId, orderId, sessionId } = params;
  const rooms = new Set<string>();

  if (isSpaceSessionEvent(event)) {
    if (storeId) rooms.add(buildSpaceStoreRoom(storeId));
    return rooms;
  }

  if (storeId) rooms.add(buildStoreRoom(storeId));
  if (event === 'order.status_changed' && orderId) {
    rooms.add(buildOrderRoom(orderId));
  }
  if (isVoucherOrderEvent(event)) {
    const orderNo = readNonEmptyString(payload.orderNo);
    if (storeId && payload.customerOnly !== true) {
      rooms.add(buildVoucherOrderStoreRoom(storeId));
    }
    if (event === 'voucher_order.status_changed' && orderNo) {
      rooms.add(buildVoucherOrderRoom(orderNo));
    }
  }
  if (isSelfOrderEvent(event)) {
    if (storeId) rooms.add(buildSelfOrderingStoreRoom(storeId));
  } else if (sessionId) {
    rooms.add(buildSessionRoom(sessionId));
  }
  return rooms;
};
