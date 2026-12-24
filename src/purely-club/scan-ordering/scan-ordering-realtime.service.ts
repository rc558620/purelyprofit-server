import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import type { Namespace } from 'socket.io';
import { RedisService } from '../../redis/redis.service';
import { buildSpaceStorePresenceKey } from '../../redis/cache-keys';
import {
  dispatchRealtimeMessage,
  type RealtimeDispatchDeps,
} from './scan-ordering-realtime-dispatch.helper';
import { publishRealtimeEvent } from './scan-ordering-realtime-publish.helper';
import {
  buildOrderRoom,
  buildSelfOrderingStoreRoom,
  buildSessionRoom,
  buildSpaceStorePresenceMember,
  buildSpaceStoreRoom,
  buildStoreRoom,
  buildVoucherOrderRoom,
  buildVoucherOrderStoreRoom,
  SCAN_ORDERING_REALTIME_CHANNEL,
  SPACE_STORE_PRESENCE_TTL_SECONDS,
} from './scan-ordering-realtime.shared';
import type {
  OrderCreatedPayload,
  OrderStatusChangedPayload,
  RealtimeEvent,
  RealtimeMessage,
  SelfOrderCreatedPayload,
  SelfOrderStatusChangedPayload,
  ServiceCallCreatedPayload,
  ServiceCallUpdatedPayload,
  SpaceSessionAutoCheckoutFailedPayload,
  SpaceSessionLivePreviewPayload,
  SpaceSessionSettledPayload,
  VoucherOrderConfirmedPayload,
  VoucherOrderCreatedPayload,
  VoucherOrderStatusChangedPayload,
} from './scan-ordering-realtime.types';

export { SCAN_ORDERING_NAMESPACE } from './scan-ordering-realtime.shared';

@Injectable()
export class ScanOrderingRealtimeService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(ScanOrderingRealtimeService.name);
  private namespace: Namespace | null = null;
  private socketIoAdapterReady = false;
  private socketIoAdapterReadyResolver: (() => void) | null = null;
  private readonly socketIoAdapterReadyPromise = new Promise<void>(
    (resolve) => {
      this.socketIoAdapterReadyResolver = resolve;
    },
  );
  private unsubscribeRedis: (() => Promise<void>) | null = null;
  private readonly nativeOrderSubscribers = new Map<
    number,
    Set<(payload: unknown) => void>
  >();
  private readonly nativeVoucherOrderSubscribers = new Map<
    string,
    Set<(payload: unknown) => void>
  >();

  constructor(private readonly redisService: RedisService) {}

  async onModuleInit(): Promise<void> {
    this.unsubscribeRedis = await this.redisService.subscribe(
      SCAN_ORDERING_REALTIME_CHANNEL,
      (message) => this.handleRedisMessage(message),
    );
  }

  async onModuleDestroy(): Promise<void> {
    await this.unsubscribeRedis?.();
    this.unsubscribeRedis = null;
  }

  // 只能保存 /scan-ordering Namespace；使用顶层 Server 会把事件发到默认 / namespace。
  bindNamespace(namespace: Namespace): void {
    this.namespace = namespace;
  }

  markSocketIoAdapterReady(): void {
    this.socketIoAdapterReady = true;
    this.socketIoAdapterReadyResolver?.();
    this.socketIoAdapterReadyResolver = null;
  }

  async checkReadiness(): Promise<void> {
    if (!this.unsubscribeRedis || !this.socketIoAdapterReady) {
      throw new Error('扫码点餐实时订阅或 Socket.IO Redis adapter 尚未建立');
    }
    await this.redisService.checkReadiness();
  }

  publishOrderStatusChanged(payload: OrderStatusChangedPayload): void {
    this.publish('order.status_changed', payload);
  }

  publishOrderCreated(payload: OrderCreatedPayload): void {
    this.publish('order.created', payload);
  }

  /** 团购券新订单创建（purelyClub 支付成功后广播，商家端全局通知） */
  publishVoucherOrderCreated(payload: VoucherOrderCreatedPayload): void {
    this.publish('voucher_order.created', payload);
  }

  /** 团购券订单商家确认（仅记录确认信息，不改变订单状态） */
  publishVoucherOrderConfirmed(payload: VoucherOrderConfirmedPayload): void {
    this.publish('voucher_order.confirmed', payload);
  }

  /** 团购券订单状态变更（开台核销 used / 商家拒绝退款 refunded） */
  publishVoucherOrderStatusChanged(
    payload: VoucherOrderStatusChangedPayload,
  ): void {
    this.publish('voucher_order.status_changed', payload);
  }

  publishServiceCallCreated(payload: ServiceCallCreatedPayload): void {
    this.publish('service_call.created', payload);
  }

  /** 自助下单新订单（purelyClub 支付成功后广播，商家端右下角弹窗） */
  publishSelfOrderCreated(payload: SelfOrderCreatedPayload): void {
    this.publish('self_order.created', payload);
  }

  /** 自助下单订单状态变更（当前仅支付成功与取消两种） */
  publishSelfOrderStatusChanged(payload: SelfOrderStatusChangedPayload): void {
    this.publish('self_order.status_changed', payload);
  }

  publishServiceCallUpdated(payload: ServiceCallUpdatedPayload): void {
    this.publish('service_call.updated', payload);
  }

  /** 空间会话结账完成（手动 / 自动结账共用）：商家端据此立即回源刷新房态 */
  publishSpaceSessionSettled(payload: SpaceSessionSettledPayload): void {
    this.publish('space_session.settled', payload);
  }

  /** 倒计时自动结账失败：商家端据此提示收银手动结账，避免房态卡死无人知道 */
  publishSpaceSessionAutoCheckoutFailed(
    payload: SpaceSessionAutoCheckoutFailedPayload,
  ): void {
    this.publish('space_session.auto_checkout_failed', payload);
  }

  /** 空间会话实时金额预览：仅推送到对应门店 space-store 房间 */
  publishSpaceSessionLivePreview(
    payload: SpaceSessionLivePreviewPayload,
  ): void {
    this.publish('space_session.live_preview', payload);
  }

  /**
   * 记录某连接的空间管理门店房间在线态（分钟任务按需计算）。
   * 写入失败只影响按需优化，不阻断入房。
   */
  async trackSpaceStorePresence(
    storeId: number,
    socketId: string,
    now = Date.now(),
  ): Promise<void> {
    if (!storeId || !socketId) return;
    const expiresAt = now + SPACE_STORE_PRESENCE_TTL_SECONDS * 1000;
    try {
      await this.redisService.zadd(
        buildSpaceStorePresenceKey(),
        expiresAt,
        buildSpaceStorePresenceMember(storeId, socketId),
        SPACE_STORE_PRESENCE_TTL_SECONDS,
      );
    } catch (error) {
      this.logger.debug(
        `空间门店在线态写入失败 storeId=${storeId} reason=${
          error instanceof Error ? error.message : 'UnknownError'
        }`,
      );
    }
  }

  /** 连接断开时移除该连接的门店在线态 */
  async clearSpaceStorePresence(
    storeId: number,
    socketId: string,
  ): Promise<void> {
    if (!storeId || !socketId) return;
    try {
      await this.redisService.zrem(
        buildSpaceStorePresenceKey(),
        buildSpaceStorePresenceMember(storeId, socketId),
      );
    } catch (error) {
      this.logger.debug(
        `空间门店在线态清理失败 storeId=${storeId} reason=${
          error instanceof Error ? error.message : 'UnknownError'
        }`,
      );
    }
  }

  /**
   * 读取当前存在在线订阅的门店 ID 列表（固定 2 次 Redis RTT）。
   *
   * 返回 null 表示在线态不可用（Redis 异常），调用方应按「全部门店」兜底，
   * 不能把读取失败当成「无人在线」而跳过推送。
   */
  async getOnlineSpaceStoreIds(now = Date.now()): Promise<number[] | null> {
    try {
      const key = buildSpaceStorePresenceKey();
      await this.redisService.zremrangebyscore(key, '-inf', now);
      const members = await this.redisService.zrange(key, 0, -1);
      const storeIds = new Set<number>();
      for (const member of members) {
        const storeId = Number.parseInt(member.split(':')[0] ?? '', 10);
        if (Number.isInteger(storeId) && storeId > 0) storeIds.add(storeId);
      }
      return Array.from(storeIds);
    } catch (error) {
      this.logger.debug(
        `空间门店在线态读取失败，按全部门店兜底 reason=${
          error instanceof Error ? error.message : 'UnknownError'
        }`,
      );
      return null;
    }
  }

  subscribeNativeOrder(
    orderId: number,
    listener: (payload: unknown) => void,
  ): () => void {
    return this.registerNativeSubscriber(
      this.nativeOrderSubscribers,
      orderId,
      listener,
    );
  }

  subscribeNativeVoucherOrder(
    orderNo: string,
    listener: (payload: unknown) => void,
  ): () => void {
    return this.registerNativeSubscriber(
      this.nativeVoucherOrderSubscribers,
      orderNo,
      listener,
    );
  }

  storeRoom(storeId: number): string {
    return buildStoreRoom(storeId);
  }

  orderRoom(orderId: number): string {
    return buildOrderRoom(orderId);
  }

  voucherOrderRoom(orderNo: string): string {
    return buildVoucherOrderRoom(orderNo);
  }

  /** 团购券订单门店房间（商家端订阅，校验 space:view，与扫码点餐 store 房间隔离） */
  voucherOrderStoreRoom(storeId: number): string {
    return buildVoucherOrderStoreRoom(storeId);
  }

  /** 自助下单门店房间（商家端订阅，校验 self-ordering 权限，与其他业务房间隔离） */
  selfOrderingStoreRoom(storeId: number): string {
    return buildSelfOrderingStoreRoom(storeId);
  }

  /** 空间管理门店房间（商家端订阅，校验 space:view，与扫码点餐房间隔离） */
  spaceStoreRoom(storeId: number): string {
    return buildSpaceStoreRoom(storeId);
  }

  sessionRoom(sessionId: number): string {
    return buildSessionRoom(sessionId);
  }

  private publish(event: RealtimeEvent, payload: object): void {
    void publishRealtimeEvent({
      redisService: this.redisService,
      logger: this.logger,
      event,
      payload,
    });
  }

  private handleRedisMessage(message: string): void {
    try {
      const realtimeMessage = JSON.parse(message) as RealtimeMessage;
      void dispatchRealtimeMessage(realtimeMessage, this.buildDispatchDeps());
    } catch (error) {
      this.logger.error(
        `解析扫码点餐实时事件失败: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private buildDispatchDeps(): RealtimeDispatchDeps {
    return {
      waitForAdapterReady: () => this.socketIoAdapterReadyPromise,
      getNamespace: () => this.namespace,
      logger: this.logger,
      onNativeOrderEvent: (orderId, payload) =>
        this.publishToNativeOrderSubscribers(orderId, payload),
      onNativeVoucherOrderEvent: (orderNo, payload) =>
        this.publishToNativeVoucherOrderSubscribers(orderNo, payload),
    };
  }

  private registerNativeSubscriber<K>(
    registry: Map<K, Set<(payload: unknown) => void>>,
    key: K,
    listener: (payload: unknown) => void,
  ): () => void {
    const listeners = registry.get(key) ?? new Set();
    listeners.add(listener);
    registry.set(key, listeners);
    return () => {
      const current = registry.get(key);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) registry.delete(key);
    };
  }

  private publishToNativeOrderSubscribers(
    orderId: number,
    message: unknown,
  ): void {
    const listeners = this.nativeOrderSubscribers.get(orderId);
    const connectionCount = listeners?.size ?? 0;
    this.logger.debug(
      `原生订单 WebSocket 推送: orderId=${orderId}, connections=${connectionCount}, pid=${process.pid}`,
    );
    for (const listener of listeners ?? []) {
      listener(message);
    }
  }

  private publishToNativeVoucherOrderSubscribers(
    orderNo: string,
    message: unknown,
  ): void {
    const listeners = this.nativeVoucherOrderSubscribers.get(orderNo);
    const connectionCount = listeners?.size ?? 0;
    this.logger.debug(
      `原生团购券订单 WebSocket 推送: orderNo=${orderNo}, connections=${connectionCount}, pid=${process.pid}`,
    );
    for (const listener of listeners ?? []) {
      listener(message);
    }
  }
}
