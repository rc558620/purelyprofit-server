/**
 * 任务包 D 专项（1）：分片频道解析、本地过滤纯函数、单连接分片订阅注册表
 * 引用计数、10s 防抖退订、原生订阅全分片兜底与失败降级。
 */
import { Logger } from '@nestjs/common';
import {
  ALL_SHARD_CHANNELS,
  buildShardChannel,
  resolveRealtimePublishChannel,
  SCAN_ORDERING_BROADCAST_CHANNEL,
  SCAN_ORDERING_SHARD_COUNT,
  ScanOrderingShardRegistry,
  SHARD_UNSUBSCRIBE_DEBOUNCE_MS,
  shouldDispatchLocally,
} from './scan-ordering-realtime-shard.helper';
import { SCAN_ORDERING_REALTIME_CHANNEL } from './scan-ordering-realtime.shared';
import type { RealtimeMessage } from './scan-ordering-realtime.types';

interface FakeSubscriber {
  subscribedChannels: Set<string>;
  status: string;
  on: jest.Mock;
  subscribe: jest.Mock;
  unsubscribe: jest.Mock;
  quit: jest.Mock;
}

const makeFakeSubscriber = (): FakeSubscriber => {
  const subscribedChannels = new Set<string>();
  const fake: FakeSubscriber = {
    subscribedChannels,
    status: 'ready',
    on: jest.fn(() => fake),
    subscribe: jest.fn((...channels: string[]) => {
      channels.forEach((channel) => subscribedChannels.add(channel));
      return Promise.resolve(subscribedChannels.size);
    }),
    unsubscribe: jest.fn((channel: string) => {
      subscribedChannels.delete(channel);
      return Promise.resolve(subscribedChannels.size);
    }),
    quit: jest.fn(() => Promise.resolve('OK')),
  };
  return fake;
};

describe('分片频道解析与本地过滤纯函数', () => {
  it('resolveRealtimePublishChannel：storeId % 32 分片、无 storeId 走 broadcast、开关关闭走全局频道', () => {
    expect(resolveRealtimePublishChannel(37, true)).toBe(
      `${SCAN_ORDERING_REALTIME_CHANNEL}:shard:5`,
    );
    expect(resolveRealtimePublishChannel(999, true)).toBe(
      buildShardChannel(999),
    );
    expect(resolveRealtimePublishChannel(undefined, true)).toBe(
      SCAN_ORDERING_BROADCAST_CHANNEL,
    );
    expect(resolveRealtimePublishChannel('bad', true)).toBe(
      SCAN_ORDERING_BROADCAST_CHANNEL,
    );
    expect(resolveRealtimePublishChannel(0, true)).toBe(
      SCAN_ORDERING_BROADCAST_CHANNEL,
    );
    expect(resolveRealtimePublishChannel(37, false)).toBe(
      SCAN_ORDERING_REALTIME_CHANNEL,
    );
    expect(ALL_SHARD_CHANNELS).toHaveLength(SCAN_ORDERING_SHARD_COUNT);
    expect(SCAN_ORDERING_SHARD_COUNT).toBe(32);
  });

  it('shouldDispatchLocally：非活跃门店丢弃；本机原生订单/券单回调精准放行；无 storeId 放行', () => {
    const activeStores = new Set([37]);
    const nativeOrders = new Set([500]);
    const nativeVouchers = new Set(['V-100']);
    const filter = (event: string, payload: Record<string, unknown>) =>
      shouldDispatchLocally({
        shardedEnabled: true,
        message: { event, payload } as unknown as RealtimeMessage,
        hasLocalActiveStore: (id) => activeStores.has(id),
        hasNativeOrderSubscriber: (id) => nativeOrders.has(id),
        hasNativeVoucherSubscriber: (no) => nativeVouchers.has(no),
      });

    expect(filter('order.created', { storeId: 37 })).toBe(true);
    expect(filter('order.created', { storeId: 38 })).toBe(false);
    expect(filter('order.status_changed', { storeId: 38, orderId: 500 })).toBe(
      true,
    );
    expect(filter('order.status_changed', { storeId: 38, orderId: 501 })).toBe(
      false,
    );
    expect(
      filter('voucher_order.status_changed', { storeId: 38, orderNo: 'V-100' }),
    ).toBe(true);
    expect(
      filter('voucher_order.created', { storeId: 38, orderNo: 'V-100' }),
    ).toBe(false);
    expect(filter('order.created', {})).toBe(true);
  });
});

describe('ScanOrderingShardRegistry 单连接动态分片订阅', () => {
  let fakeSubscriber: FakeSubscriber;
  let createSubscriber: jest.Mock;
  let registry: ScanOrderingShardRegistry;

  beforeEach(() => {
    jest.useFakeTimers();
    fakeSubscriber = makeFakeSubscriber();
    createSubscriber = jest.fn(() => fakeSubscriber);
    registry = new ScanOrderingShardRegistry({
      createSubscriber: createSubscriber as never,
      logger: new Logger('test-shard'),
      onMessage: jest.fn(),
    });
  });

  afterEach(async () => {
    await registry.dispose();
    jest.useRealTimers();
  });

  it('init 常驻订阅 broadcast 与全局兜底频道，不额外 duplicate 连接', async () => {
    await registry.init();
    expect(createSubscriber).toHaveBeenCalledTimes(1);
    expect(
      fakeSubscriber.subscribedChannels.has(SCAN_ORDERING_BROADCAST_CHANNEL),
    ).toBe(true);
    expect(
      fakeSubscriber.subscribedChannels.has(SCAN_ORDERING_REALTIME_CHANNEL),
    ).toBe(true);
    expect(fakeSubscriber.subscribe).not.toHaveBeenCalledWith(
      expect.stringContaining(':shard:'),
    );
  });

  it('retainStore 订阅对应分片后返回；引用归零 10s 后防抖退订，执行前复查引用', async () => {
    await registry.init();
    await registry.retainStore(37);
    expect(fakeSubscriber.subscribedChannels.has(buildShardChannel(37))).toBe(
      true,
    );
    expect(registry.hasLocalActiveStore(37)).toBe(true);

    await registry.retainStore(37);
    registry.releaseStore(37);
    jest.advanceTimersByTime(SHARD_UNSUBSCRIBE_DEBOUNCE_MS + 1);
    expect(fakeSubscriber.unsubscribe).not.toHaveBeenCalled();

    registry.releaseStore(37);
    jest.advanceTimersByTime(SHARD_UNSUBSCRIBE_DEBOUNCE_MS - 1);
    expect(fakeSubscriber.unsubscribe).not.toHaveBeenCalled();
    jest.advanceTimersByTime(2);
    expect(fakeSubscriber.unsubscribe).toHaveBeenCalledWith(
      buildShardChannel(37),
    );
    expect(registry.hasLocalActiveStore(37)).toBe(false);
  });

  it('防抖窗口内重新 retain 同一分片则取消退订，到期不执行 unsubscribe', async () => {
    await registry.init();
    await registry.retainStore(37);
    registry.releaseStore(37);
    jest.advanceTimersByTime(5_000);
    await registry.retainStore(37);
    jest.advanceTimersByTime(SHARD_UNSUBSCRIBE_DEBOUNCE_MS * 2);
    expect(fakeSubscriber.unsubscribe).not.toHaveBeenCalled();
  });

  it('原生订阅者存在时单连接订阅全部 32 分片；原生归零后按门店引用恢复裁剪', async () => {
    await registry.init();
    await registry.retainStore(37);
    registry.updateNativeSubscriberCount(1);
    await jest.advanceTimersByTimeAsync(0);

    for (const channel of ALL_SHARD_CHANNELS) {
      expect(fakeSubscriber.subscribedChannels.has(channel)).toBe(true);
    }
    expect(createSubscriber).toHaveBeenCalledTimes(1);

    registry.releaseStore(37);
    jest.advanceTimersByTime(SHARD_UNSUBSCRIBE_DEBOUNCE_MS * 2);
    expect(fakeSubscriber.unsubscribe).not.toHaveBeenCalled();

    registry.updateNativeSubscriberCount(0);
    jest.advanceTimersByTime(SHARD_UNSUBSCRIBE_DEBOUNCE_MS + 1);
    expect(fakeSubscriber.unsubscribe).toHaveBeenCalledTimes(32);
    expect(fakeSubscriber.subscribedChannels.has(buildShardChannel(37))).toBe(
      false,
    );
  });

  it('单分片 SUBSCRIBE 失败时自动降级订阅全部 32 分片兜底', async () => {
    await registry.init();
    fakeSubscriber.subscribe.mockImplementationOnce(() =>
      Promise.reject(new Error('redis transient error')),
    );
    await registry.retainStore(37);
    await jest.advanceTimersByTimeAsync(0);
    for (const channel of ALL_SHARD_CHANNELS) {
      expect(fakeSubscriber.subscribedChannels.has(channel)).toBe(true);
    }
  });
});
