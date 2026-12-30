import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Namespace } from 'socket.io';
import { RedisService } from '../../redis/redis.service';
import type { RealtimeDispatchDeps } from './scan-ordering-realtime-dispatch.helper';
import { publishRealtimeEvent } from './scan-ordering-realtime-publish.helper';
import { handleRealtimeRedisMessage } from './scan-ordering-realtime-receive.helper';
import { chunkSpaceLivePreviewItems } from './scan-ordering-realtime-batch.helper';
import { NativeRealtimeSubscriberRegistry } from './scan-ordering-realtime-native.helper';
import {
  resolveRealtimePublishChannel,
  ScanOrderingShardRegistry,
} from './scan-ordering-realtime-shard.helper';
import {
  clearSpaceStorePresenceState,
  readOnlineSpaceStoreIds,
  trackSpaceStorePresenceState,
} from './scan-ordering-space-presence.helper';
import {
  buildOrderRoom,
  buildSelfOrderingStoreRoom,
  buildSessionRoom,
  buildSpaceStoreRoom,
  buildStoreRoom,
  buildVoucherOrderRoom,
  buildVoucherOrderStoreRoom,
  SCAN_ORDERING_REALTIME_CHANNEL,
} from './scan-ordering-realtime.shared';
import {
  SPACE_LIVE_PREVIEW_BATCH_EVENT,
  type OrderCreatedPayload,
  type OrderStatusChangedPayload,
  type RealtimeEvent,
  type SelfOrderCreatedPayload,
  type SelfOrderStatusChangedPayload,
  type ServiceCallCreatedPayload,
  type ServiceCallUpdatedPayload,
  type SpaceSessionAutoCheckoutFailedPayload,
  type SpaceSessionLivePreviewPayload,
  type SpaceSessionSettledPayload,
  type VoucherOrderConfirmedPayload,
  type VoucherOrderCreatedPayload,
  type VoucherOrderStatusChangedPayload,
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
  private shardRegistry: ScanOrderingShardRegistry | null = null;
  private currentNativeSubscriberCount = 0;
  private readonly nativeRegistry = new NativeRealtimeSubscriberRegistry(
    (total) => {
      this.currentNativeSubscriberCount = total;
      this.shardRegistry?.updateNativeSubscriberCount(total);
    },
  );

  constructor(
    private readonly redisService: RedisService,
    private readonly configService: ConfigService,
  ) {}

  async onModuleInit(): Promise<void> {
    if (this.isShardedSubscribeEnabled()) {
      const registry = this.getOrCreateShardRegistry();
      registry.updateNativeSubscriberCount(this.currentNativeSubscriberCount);
      await registry.init();
      return;
    }
    this.unsubscribeRedis = await this.redisService.subscribe(
      SCAN_ORDERING_REALTIME_CHANNEL,
      (message) => {
        void this.handleRedisMessage(message);
      },
    );
  }

  async onModuleDestroy(): Promise<void> {
    await this.unsubscribeRedis?.();
    this.unsubscribeRedis = null;
    await this.shardRegistry?.dispose();
    this.shardRegistry = null;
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
    if (!this.isRealtimeSubscriptionReady() || !this.socketIoAdapterReady) {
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
   * 批量空间实时预览发布：一次或少量多次 Redis PUBLISH（内部按 100 条 / 256KB 分块）。
   * 接收端本地逐项展开为单条 `space_session.live_preview`，前端协议零变更。
   */
  publishSpaceSessionLivePreviewBatch(
    storeId: number,
    items: SpaceSessionLivePreviewPayload[],
  ): void {
    if (!storeId || items.length === 0) return;
    for (const chunk of chunkSpaceLivePreviewItems(items)) {
      void publishRealtimeEvent({
        redisService: this.redisService,
        logger: this.logger,
        event: SPACE_LIVE_PREVIEW_BATCH_EVENT,
        payload: { storeId, items: chunk },
        channel: this.resolvePublishChannel(storeId),
      });
    }
  }

  /**
   * 门店房间入房 ack 前调用：确保分片模式下本 Worker 已订阅该门店所在 shard。
   * 与 releaseStoreShardSubscription 成对使用（非分片模式下为 no-op）。
   */
  async acquireStoreShardSubscription(storeId: number): Promise<void> {
    if (!this.isShardedSubscribeEnabled() || storeId <= 0) return;
    await this.getOrCreateShardRegistry().retainStore(storeId);
  }

  /** 释放门店分片引用（断连或入房失败回滚时调用） */
  releaseStoreShardSubscription(storeId: number): void {
    if (storeId <= 0) return;
    this.shardRegistry?.releaseStore(storeId);
  }

  /** 记录某连接的空间管理门店房间在线态（分钟任务按需计算） */
  async trackSpaceStorePresence(
    storeId: number,
    socketId: string,
    now = Date.now(),
  ): Promise<void> {
    return trackSpaceStorePresenceState(
      this.redisService,
      this.logger,
      storeId,
      socketId,
      now,
    );
  }

  async clearSpaceStorePresence(
    storeId: number,
    socketId: string,
  ): Promise<void> {
    return clearSpaceStorePresenceState(
      this.redisService,
      this.logger,
      storeId,
      socketId,
    );
  }

  /** 读取当前存在在线订阅的门店 ID 列表；Redis 异常返回 null 由调用方全量兜底 */
  async getOnlineSpaceStoreIds(now = Date.now()): Promise<number[] | null> {
    return readOnlineSpaceStoreIds(this.redisService, this.logger, now);
  }

  subscribeNativeOrder(
    orderId: number,
    listener: (payload: unknown) => void,
  ): () => void {
    return this.nativeRegistry.subscribeOrder(orderId, listener);
  }

  subscribeNativeVoucherOrder(
    orderNo: string,
    listener: (payload: unknown) => void,
  ): () => void {
    return this.nativeRegistry.subscribeVoucherOrder(orderNo, listener);
  }

  subscribeNativeSelfOrder(
    orderNo: string,
    listener: (payload: unknown) => void,
  ): () => void {
    return this.nativeRegistry.subscribeSelfOrder(orderNo, listener);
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

  voucherOrderStoreRoom(storeId: number): string {
    return buildVoucherOrderStoreRoom(storeId);
  }

  selfOrderingStoreRoom(storeId: number): string {
    return buildSelfOrderingStoreRoom(storeId);
  }

  spaceStoreRoom(storeId: number): string {
    return buildSpaceStoreRoom(storeId);
  }

  sessionRoom(sessionId: number): string {
    return buildSessionRoom(sessionId);
  }

  private isShardedSubscribeEnabled(): boolean {
    return (
      this.configService.get<boolean>(
        'scanOrdering.realtimeShardedSubscribeEnabled',
      ) ?? true
    );
  }

  private isRealtimeSubscriptionReady(): boolean {
    if (this.isShardedSubscribeEnabled()) return this.shardRegistry !== null;
    return this.unsubscribeRedis !== null;
  }

  private resolvePublishChannel(storeId: unknown): string {
    return resolveRealtimePublishChannel(
      storeId,
      this.isShardedSubscribeEnabled(),
    );
  }

  private getOrCreateShardRegistry(): ScanOrderingShardRegistry {
    if (!this.shardRegistry) {
      this.shardRegistry = new ScanOrderingShardRegistry({
        createSubscriber: () => this.redisService.getClient().duplicate(),
        logger: this.logger,
        onMessage: (message) => {
          void this.handleRedisMessage(message);
        },
      });
    }
    return this.shardRegistry;
  }

  private publish(event: RealtimeEvent, payload: object): void {
    void publishRealtimeEvent({
      redisService: this.redisService,
      logger: this.logger,
      event,
      payload,
      channel: this.resolvePublishChannel(
        (payload as Record<string, unknown>).storeId,
      ),
    });
  }

  private async handleRedisMessage(message: string): Promise<void> {
    await handleRealtimeRedisMessage(message, {
      shardedEnabled: () => this.isShardedSubscribeEnabled(),
      dispatchDeps: this.buildDispatchDeps(),
      hasLocalActiveStore: (storeId) =>
        this.shardRegistry?.hasLocalActiveStore(storeId) ?? false,
      hasNativeOrderSubscriber: (orderId) =>
        this.nativeRegistry.hasOrderSubscriber(orderId),
      hasNativeVoucherSubscriber: (orderNo) =>
        this.nativeRegistry.hasVoucherOrderSubscriber(orderNo),
      hasNativeSelfOrderSubscriber: (orderNo) =>
        this.nativeRegistry.hasSelfOrderSubscriber(orderNo),
    });
  }

  private buildDispatchDeps(): RealtimeDispatchDeps {
    return {
      waitForAdapterReady: () => this.socketIoAdapterReadyPromise,
      getNamespace: () => this.namespace,
      logger: this.logger,
      onNativeOrderEvent: (orderId, payload) =>
        this.nativeRegistry.publishOrder(orderId, payload),
      onNativeVoucherOrderEvent: (orderNo, payload) =>
        this.nativeRegistry.publishVoucherOrder(orderNo, payload),
      onNativeSelfOrderEvent: (orderNo, payload) =>
        this.nativeRegistry.publishSelfOrder(orderNo, payload),
    };
  }
}
