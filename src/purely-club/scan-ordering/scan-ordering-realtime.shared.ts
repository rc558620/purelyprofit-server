/**
 * 扫码点餐实时服务的共享常量、房间命名与纯函数工具。
 * 与 `scan-ordering-realtime.service.ts` 分离，避免服务文件超过 400 行。
 */
import type { RealtimeEvent } from './scan-ordering-realtime.types';

export const SCAN_ORDERING_NAMESPACE = '/scan-ordering';
export const SCAN_ORDERING_REALTIME_CHANNEL =
  'purelyprofit:scan-ordering:realtime:v1';

/**
 * 事件发布失败的重试退避（毫秒）。
 *
 * 覆盖 Redis 短暂断连 / 重连窗口；总耗时约 1.4s，不阻塞业务链路
 * （publish 是 fire-and-forget），但能把「事件永久丢失」压到极小概率。
 */
export const SCAN_ORDERING_PUBLISH_RETRY_DELAYS_MS = [100, 300, 1000];

/** 空间门店房间在线订阅态 TTL（秒）：断开时主动移除，TTL 仅兜底进程异常退出 */
export const SPACE_STORE_PRESENCE_TTL_SECONDS = 15 * 60;

export const buildStoreRoom = (storeId: number): string => `store:${storeId}`;

export const buildOrderRoom = (orderId: number): string => `order:${orderId}`;

export const buildVoucherOrderRoom = (orderNo: string): string =>
  `voucher-order:${orderNo}`;

/** 团购券订单门店房间（商家端订阅，校验 space:view，与扫码点餐 store 房间隔离） */
export const buildVoucherOrderStoreRoom = (storeId: number): string =>
  `voucher-store:${storeId}`;

/** 自助下单门店房间（商家端订阅，校验 self-ordering 权限，与其他业务房间隔离） */
export const buildSelfOrderingStoreRoom = (storeId: number): string =>
  `self-ordering-store:${storeId}`;

/** 空间管理门店房间（商家端订阅，校验 space:view，与扫码点餐房间隔离） */
export const buildSpaceStoreRoom = (storeId: number): string =>
  `space-store:${storeId}`;

export const buildSessionRoom = (sessionId: number): string =>
  `session:${sessionId}`;

/** 在线态成员：`${storeId}:${socketId}`（socketId 仅作去重与断开清理定位） */
export const buildSpaceStorePresenceMember = (
  storeId: number,
  socketId: string,
): string => `${storeId}:${socketId}`;

export const readPositiveInt = (value: unknown): number | null =>
  typeof value === 'number' && Number.isInteger(value) && value > 0
    ? value
    : null;

export const readNonEmptyString = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 ? value : null;

export const isVoucherOrderEvent = (event: RealtimeEvent): boolean =>
  event === 'voucher_order.created' ||
  event === 'voucher_order.confirmed' ||
  event === 'voucher_order.status_changed';

export const isSpaceSessionEvent = (event: RealtimeEvent): boolean =>
  event === 'space_session.settled' ||
  event === 'space_session.auto_checkout_failed' ||
  event === 'space_session.live_preview';

export const isSelfOrderEvent = (event: RealtimeEvent): boolean =>
  event === 'self_order.created' || event === 'self_order.status_changed';
