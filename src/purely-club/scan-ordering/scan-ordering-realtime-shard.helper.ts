/**
 * 扫码点餐实时事件分片精准投递：固定 32 分片路由、单 Redis subscriber 多频道订阅、
 * 门店引用计数与 10s 防抖退订、原生 WS 订阅者全分片保守兜底。
 */
import type { Logger } from '@nestjs/common';
import type Redis from 'ioredis';
import {
  readNonEmptyString,
  readPositiveInt,
  SCAN_ORDERING_REALTIME_CHANNEL,
} from './scan-ordering-realtime.shared';
import type { RealtimeMessage } from './scan-ordering-realtime.types';

export const SCAN_ORDERING_SHARD_COUNT = 32;
export const SHARD_UNSUBSCRIBE_DEBOUNCE_MS = 10_000;

export const buildShardChannelByIndex = (shardIndex: number): string =>
  `${SCAN_ORDERING_REALTIME_CHANNEL}:shard:${shardIndex}`;

export const buildShardChannel = (storeId: number): string =>
  buildShardChannelByIndex(Math.abs(storeId) % SCAN_ORDERING_SHARD_COUNT);

/** 无有效 storeId 事件的专用广播频道（所有分片 Worker 常驻订阅） */
export const SCAN_ORDERING_BROADCAST_CHANNEL = `${SCAN_ORDERING_REALTIME_CHANNEL}:broadcast`;

export const ALL_SHARD_CHANNELS: readonly string[] = Array.from(
  { length: SCAN_ORDERING_SHARD_COUNT },
  (_, index) => buildShardChannelByIndex(index),
);

/** 发布路由：分片关闭走旧全局频道；开启时有有效 storeId 走分片、否则走广播频道 */
export const resolveRealtimePublishChannel = (
  storeId: unknown,
  shardedEnabled: boolean,
): string => {
  if (!shardedEnabled) return SCAN_ORDERING_REALTIME_CHANNEL;
  const validStoreId = readPositiveInt(storeId);
  if (!validStoreId) return SCAN_ORDERING_BROADCAST_CHANNEL;
  return buildShardChannel(validStoreId);
};

export interface LocalDeliveryFilterInput {
  shardedEnabled: boolean;
  message: RealtimeMessage;
  hasLocalActiveStore: (storeId: number) => boolean;
  hasNativeOrderSubscriber: (orderId: number) => boolean;
  hasNativeVoucherSubscriber: (orderNo: string) => boolean;
  hasNativeSelfOrderSubscriber?: (orderNo: string) => boolean;
}

/**
 * 分片模式下本机是否需要进入分发（O(1) 判断）：
 * - 非分片模式 / 无有效 storeId（广播兜底）一律放行；
 * - 本机持有该门店任意活跃 Socket.IO 房间订阅（含 C 端订单/会话/券房间）放行；
 * - 本机持有该订单 / 团购券单的原生 WS 订阅者放行（方案 b 防漏的关键）；
 * - 其余直接丢弃，不进入 dispatchRealtimeMessage。
 */
export const shouldDispatchLocally = (
  input: LocalDeliveryFilterInput,
): boolean => {
  if (!input.shardedEnabled) return true;
  const { payload, event } = input.message;
  const storeId = readPositiveInt(payload.storeId);
  if (!storeId) return true;
  if (input.hasLocalActiveStore(storeId)) return true;

  if (event === 'order.status_changed') {
    const orderId = readPositiveInt(payload.orderId);
    return orderId !== null && input.hasNativeOrderSubscriber(orderId);
  }
  if (event === 'voucher_order.status_changed') {
    const orderNo = readNonEmptyString(payload.orderNo);
    return orderNo !== null && input.hasNativeVoucherSubscriber(orderNo);
  }
  if (event === 'self_order.status_changed') {
    const orderNo = readNonEmptyString(payload.orderNo);
    return (
      orderNo !== null && Boolean(input.hasNativeSelfOrderSubscriber?.(orderNo))
    );
  }
  return false;
};

export interface ShardSubscriptionRegistryDeps {
  /** 由 RedisService 底层客户端 duplicate 出专用 subscriber（禁止业务文件 new Redis） */
  createSubscriber: () => Redis;
  logger: Logger;
  onMessage: (message: string) => void;
}

/**
 * 单条 Redis subscriber 连接上的动态分片订阅注册表。
 *
 * 不变量：
 * - 所有分片频道 + broadcast 频道 + 全局兜底频道共用同一条 subscriber 连接；
 * - `activeStoreRefs` 记录本 Worker 持有的门店连接引用计数，保证 ack 成功前对应 shard 已 SUBSCRIBE；
 * - 引用归零后延迟 10s 再 unsubscribe，执行前复查引用仍为 0（避免门店进出抖动导致频繁 SUB/UNSUB）；
 * - 只要本机还有原生订单/团购券订阅者，就订阅全部 32 个分片，从根上杜绝原生 WS 漏推。
 */
export class ScanOrderingShardRegistry {
  private subscriber: Redis | null = null;
  private readonly activeStoreRefs = new Map<number, number>();
  private readonly subscribedChannels = new Set<string>();
  private readonly pendingSubscribes = new Map<string, Promise<boolean>>();
  private readonly unsubscribeTimers = new Map<string, NodeJS.Timeout>();
  private nativeSubscriberCount = 0;
  private disposed = false;

  constructor(private readonly deps: ShardSubscriptionRegistryDeps) {}

  async init(): Promise<void> {
    if (this.subscriber || this.disposed) return;
    const subscriber = this.deps.createSubscriber();
    this.subscriber = subscriber;
    subscriber.on('error', (error: Error) => {
      this.deps.logger.error(
        `[scan-ordering-shard] subscriber 连接异常: ${error.message}`,
        error.stack,
      );
    });
    subscriber.on('message', (_channel: string, message: string) => {
      this.deps.onMessage(message);
    });
    const baseChannels = [
      SCAN_ORDERING_REALTIME_CHANNEL,
      SCAN_ORDERING_BROADCAST_CHANNEL,
    ];
    const initialShards =
      this.nativeSubscriberCount > 0
        ? [...ALL_SHARD_CHANNELS]
        : this.collectActiveShardChannels();
    await this.subscribeChannels([...baseChannels, ...initialShards]);
  }

  /** 增加门店引用并确保对应分片已订阅（入房 ack 前 await）。 */
  async retainStore(storeId: number): Promise<void> {
    if (this.disposed) return;
    this.activeStoreRefs.set(
      storeId,
      (this.activeStoreRefs.get(storeId) ?? 0) + 1,
    );
    const channel = buildShardChannel(storeId);
    this.clearUnsubscribeTimer(channel);
    if (this.nativeSubscriberCount > 0) {
      await this.subscribeAllShardsSafely();
      return;
    }
    const ok = await this.ensureChannelSubscribed(channel);
    if (!ok && !this.disposed) {
      // 单分片订阅失败时保守降级为订阅全部分片，绝不静默丢消息
      this.deps.logger.error(
        `[scan-ordering-shard] 分片订阅失败，降级订阅全部 32 分片: channel=${channel}`,
      );
      await this.subscribeAllShardsSafely();
    }
  }

  /** 释放门店引用；分片无剩余活跃门店且无原生订阅者时进入 10s 防抖退订。 */
  releaseStore(storeId: number): void {
    const current = this.activeStoreRefs.get(storeId) ?? 0;
    if (current <= 1) {
      this.activeStoreRefs.delete(storeId);
    } else {
      this.activeStoreRefs.set(storeId, current - 1);
    }
    if (this.nativeSubscriberCount > 0 || this.disposed) return;
    const channel = buildShardChannel(storeId);
    if (!this.isShardNeededByActiveStores(channel)) {
      this.scheduleUnsubscribe(channel);
    }
  }

  hasLocalActiveStore(storeId: number): boolean {
    return this.activeStoreRefs.has(storeId);
  }

  /** 原生订单/团购券订阅者数量变化：>0 时全量订阅 32 分片，归零后按门店裁剪。 */
  updateNativeSubscriberCount(count: number): void {
    const wasEmpty = this.nativeSubscriberCount === 0;
    this.nativeSubscriberCount = Math.max(0, count);
    if (this.disposed || !this.subscriber) return;
    if (this.nativeSubscriberCount > 0) {
      if (wasEmpty) void this.subscribeAllShardsSafely();
      return;
    }
    for (const channel of ALL_SHARD_CHANNELS) {
      if (!this.isShardNeededByActiveStores(channel)) {
        this.scheduleUnsubscribe(channel);
      }
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const timer of this.unsubscribeTimers.values()) clearTimeout(timer);
    this.unsubscribeTimers.clear();
    this.pendingSubscribes.clear();
    const subscriber = this.subscriber;
    this.subscriber = null;
    this.subscribedChannels.clear();
    if (!subscriber || subscriber.status === 'end') return;
    try {
      await subscriber.quit();
    } catch (error) {
      this.deps.logger.warn(
        `[scan-ordering-shard] 关闭 subscriber 失败: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private collectActiveShardChannels(): string[] {
    const channels = new Set<string>();
    for (const storeId of this.activeStoreRefs.keys()) {
      channels.add(buildShardChannel(storeId));
    }
    return Array.from(channels);
  }

  private isShardNeededByActiveStores(channel: string): boolean {
    const match = /:shard:(\d+)$/.exec(channel);
    if (!match) return false;
    const shardIndex = Number.parseInt(match[1] ?? '', 10);
    for (const storeId of this.activeStoreRefs.keys()) {
      if (Math.abs(storeId) % SCAN_ORDERING_SHARD_COUNT === shardIndex) {
        return true;
      }
    }
    return false;
  }

  private scheduleUnsubscribe(channel: string): void {
    if (this.unsubscribeTimers.has(channel)) return;
    if (!this.subscribedChannels.has(channel)) return;
    const timer = setTimeout(() => {
      this.unsubscribeTimers.delete(channel);
      void this.unsubscribeIfStillIdle(channel);
    }, SHARD_UNSUBSCRIBE_DEBOUNCE_MS);
    timer.unref?.();
    this.unsubscribeTimers.set(channel, timer);
  }

  private async unsubscribeIfStillIdle(channel: string): Promise<void> {
    if (
      this.disposed ||
      !this.subscriber ||
      this.nativeSubscriberCount > 0 ||
      this.isShardNeededByActiveStores(channel) ||
      this.pendingSubscribes.has(channel)
    ) {
      return;
    }
    try {
      await this.subscriber.unsubscribe(channel);
      this.subscribedChannels.delete(channel);
    } catch (error) {
      this.deps.logger.warn(
        `[scan-ordering-shard] 退订分片失败（保留订阅，本地过滤兜底）: channel=${channel} reason=${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private clearUnsubscribeTimer(channel: string): void {
    const timer = this.unsubscribeTimers.get(channel);
    if (!timer) return;
    clearTimeout(timer);
    this.unsubscribeTimers.delete(channel);
  }

  private async ensureChannelSubscribed(channel: string): Promise<boolean> {
    if (this.subscribedChannels.has(channel)) return true;
    const pending = this.pendingSubscribes.get(channel);
    if (pending) return pending;
    const task = this.runPendingSubscribe(channel);
    this.pendingSubscribes.set(channel, task);
    return task;
  }

  private async runPendingSubscribe(channel: string): Promise<boolean> {
    try {
      return await this.doSubscribeChannels([channel]);
    } finally {
      this.pendingSubscribes.delete(channel);
    }
  }

  private async subscribeAllShardsSafely(): Promise<void> {
    for (const channel of [...this.unsubscribeTimers.keys()]) {
      this.clearUnsubscribeTimer(channel);
    }
    const ok = await this.subscribeChannels([...ALL_SHARD_CHANNELS]);
    if (!ok) {
      this.deps.logger.error(
        '[scan-ordering-shard] 全部分片兜底订阅失败，请检查 Redis 连接状态',
      );
    }
  }

  private async subscribeChannels(channels: string[]): Promise<boolean> {
    if (this.disposed || !this.subscriber) return false;
    const missing = channels.filter(
      (channel) => !this.subscribedChannels.has(channel),
    );
    if (missing.length === 0) return true;
    return this.doSubscribeChannels(missing);
  }

  private async doSubscribeChannels(channels: string[]): Promise<boolean> {
    // 尚未 init（如测试直接 retainStore）时先记引用，init 时会按活跃门店一次性订阅
    if (this.disposed || !this.subscriber) return !this.disposed;
    try {
      await this.subscriber.subscribe(...channels);
      if (!this.disposed) {
        for (const channel of channels) this.subscribedChannels.add(channel);
      }
      return true;
    } catch (error) {
      this.deps.logger.error(
        `[scan-ordering-shard] SUBSCRIBE 失败: count=${channels.length} reason=${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return false;
    }
  }
}
