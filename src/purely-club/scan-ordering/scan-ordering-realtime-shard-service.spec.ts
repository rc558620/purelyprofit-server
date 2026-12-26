/**
 * 任务包 D 专项（2）：ScanOrderingRealtimeService 分片模式收发与原生 WS 防漏（方案 b）、
 * 分片开关关闭回退；ScanOrderingSubscriptionService 先 SUBSCRIBE 后 ack 与权限隔离。
 */
import { ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import type { Namespace, Socket } from 'socket.io';
import type { PrismaService } from '../../prisma/prisma.service';
import type { CommerceAccessService } from '../../purely-profit/commerce/commerce-access.service';
import { RedisService } from '../../redis/redis.service';
import {
  buildShardChannel,
  SCAN_ORDERING_BROADCAST_CHANNEL,
} from './scan-ordering-realtime-shard.helper';
import { SCAN_ORDERING_REALTIME_CHANNEL } from './scan-ordering-realtime.shared';
import { ScanOrderingRealtimeService } from './scan-ordering-realtime.service';
import { ScanOrderingSubscriptionService } from './scan-ordering-subscription.service';
import type { ScanOrderingSocketAuthService } from './scan-ordering-socket-auth.service';

const flush = (): Promise<void> =>
  new Promise((resolve) => setImmediate(resolve));

const buildShardServiceHarness = async (shardedEnabled: boolean) => {
  const brokerChannels = new Set<string>();
  const brokerListeners = new Set<(ch: string, msg: string) => void>();
  const subscribeCalls: string[] = [];
  interface FakeSubscriberClient {
    status: string;
    on: (
      event: string,
      cb: (ch: string, msg: string) => void,
    ) => FakeSubscriberClient;
    subscribe: (...channels: string[]) => Promise<number>;
    unsubscribe: (channel: string) => Promise<number>;
    quit: () => Promise<string>;
  }
  const subscriberClient: FakeSubscriberClient = {
    status: 'ready',
    on: jest.fn((event: string, cb: (ch: string, msg: string) => void) => {
      if (event === 'message') brokerListeners.add(cb);
      return subscriberClient;
    }),
    subscribe: jest.fn((...channels: string[]) => {
      channels.forEach((channel) => {
        brokerChannels.add(channel);
        subscribeCalls.push(channel);
      });
      return Promise.resolve(brokerChannels.size);
    }),
    unsubscribe: jest.fn((channel: string) => {
      brokerChannels.delete(channel);
      return Promise.resolve(brokerChannels.size);
    }),
    quit: jest.fn(() => Promise.resolve('OK')),
  };
  const redisService = {
    publish: jest.fn((channel: string, message: string) => {
      let count = 0;
      if (brokerChannels.has(channel)) {
        for (const cb of brokerListeners) cb(channel, message);
        count += 1;
      }
      for (const call of legacySubscribedChannels.get(channel) ?? []) {
        call(message);
        count += 1;
      }
      return Promise.resolve(count);
    }),
    subscribe: jest.fn(
      (channel: string, listener: (message: string) => void) => {
        const set = legacySubscribedChannels.get(channel) ?? new Set();
        set.add(listener);
        legacySubscribedChannels.set(channel, set);
        return Promise.resolve(() => {
          set.delete(listener);
          return Promise.resolve();
        });
      },
    ),
    getClient: jest.fn(() => ({ duplicate: () => subscriberClient })),
  };
  const legacySubscribedChannels = new Map<
    string,
    Set<(message: string) => void>
  >();

  const module: TestingModule = await Test.createTestingModule({
    providers: [
      ScanOrderingRealtimeService,
      { provide: RedisService, useValue: redisService },
      {
        provide: ConfigService,
        useValue: {
          get: (key: string) =>
            key === 'scanOrdering.realtimeShardedSubscribeEnabled'
              ? shardedEnabled
              : undefined,
        },
      },
    ],
  }).compile();
  const service = module.get(ScanOrderingRealtimeService);
  await service.onModuleInit();
  const emit = jest.fn();
  const to = jest.fn((_rooms: string[] | string) => ({ local: { emit } }));
  service.bindNamespace({ to } as unknown as Namespace);
  service.markSocketIoAdapterReady();

  const publishExternal = (channel: string, body: unknown): Promise<number> => {
    let delivered = 0;
    if (brokerChannels.has(channel)) {
      for (const cb of brokerListeners) cb(channel, JSON.stringify(body));
      delivered += 1;
    }
    return Promise.resolve(delivered);
  };

  return {
    service,
    redisService,
    subscriberClient: {
      ...subscriberClient,
      subscribedChannels: brokerChannels,
    },
    subscribeCalls,
    subscriberClientMock: subscriberClient,
    emit,
    to,
    publishExternal,
    legacySubscribedChannels,
  };
};

describe('ScanOrderingRealtimeService 分片模式与原生 WS 防漏', () => {
  it('分片开启：按 storeId % 32 发布到分片频道；broadcast 事件发广播频道且各 Worker 常驻接收', async () => {
    const h = await buildShardServiceHarness(true);
    expect(h.redisService.subscribe).not.toHaveBeenCalled();
    expect(
      h.subscriberClient.subscribedChannels.has(
        SCAN_ORDERING_BROADCAST_CHANNEL,
      ),
    ).toBe(true);

    h.service.publishOrderStatusChanged({
      storeId: 999,
      orderId: 1,
      sessionId: 5,
      status: 'served',
      paymentStatus: 'paid',
      fulfillmentStatus: 'served',
    });
    await flush();
    expect(h.redisService.publish.mock.calls[0]?.[0]).toBe(
      buildShardChannel(999),
    );

    const received = await h.publishExternal(SCAN_ORDERING_BROADCAST_CHANNEL, {
      event: 'order.created',
      payload: { storeId: 0, orderId: 12, sessionId: null },
    });
    expect(received).toBe(1);
    await flush();
    await h.service.onModuleDestroy();
  });

  it('入房 acquire 后订阅对应分片；非本机活跃门店的分片消息本地 O(1) 丢弃不进 dispatch，本机活跃门店正常分发', async () => {
    const h = await buildShardServiceHarness(true);
    await h.service.acquireStoreShardSubscription(999);
    expect(
      h.subscriberClient.subscribedChannels.has(buildShardChannel(999)),
    ).toBe(true);

    const deliveredCount = await h.publishExternal(buildShardChannel(999), {
      event: 'order.created',
      payload: { storeId: 999, orderId: 77, sessionId: 88 },
    });
    expect(deliveredCount).toBe(1);
    await flush();
    expect(h.emit).toHaveBeenCalledWith(
      'order.created',
      expect.objectContaining({ orderId: 77 }),
    );

    // 同 shard 内不同门店（999%32=7, 45%32=13 不同，构造 999+32=1031 同 shard 但非本机活跃）
    h.emit.mockClear();
    const otherStoreInSameShard = 999 + 32;
    expect(otherStoreInSameShard % 32).toBe(999 % 32);
    await h.publishExternal(buildShardChannel(999), {
      event: 'order.created',
      payload: { storeId: otherStoreInSameShard, orderId: 78, sessionId: 89 },
    });
    await flush();
    expect(h.emit).not.toHaveBeenCalled();
    await h.service.onModuleDestroy();
  });

  it('原生 WS 防漏（方案 b）：Worker 无任何 Socket.IO 门店连接、仅有原生订阅者时，全分片订阅且原生回调送达恰好 1 次', async () => {
    const h = await buildShardServiceHarness(true);
    // 故意不 acquire 门店 999 的 Socket.IO 订阅，模拟该 Worker 只有 C 端原生 WS 订阅者
    const orderListener = jest.fn();
    const voucherListener = jest.fn();
    const unsubscribeOrder = h.service.subscribeNativeOrder(
      5001,
      orderListener,
    );
    const unsubscribeVoucher = h.service.subscribeNativeVoucherOrder(
      'VO9001',
      voucherListener,
    );
    await flush();

    // 等待全分片异步兜底订阅完成
    await flush();
    expect(
      h.subscriberClient.subscribedChannels.has(buildShardChannel(999)),
    ).toBe(true);
    expect(h.subscriberClient.subscribedChannels.size).toBeGreaterThanOrEqual(
      32,
    );

    await h.publishExternal(buildShardChannel(999), {
      event: 'order.status_changed',
      payload: { storeId: 999, orderId: 5001, sessionId: 3, status: 'served' },
    });
    await h.publishExternal(buildShardChannel(999), {
      event: 'voucher_order.status_changed',
      payload: { storeId: 999, orderNo: 'VO9001', status: 'used' },
    });
    await flush();

    expect(orderListener).toHaveBeenCalledTimes(1);
    expect(orderListener).toHaveBeenCalledWith({
      type: 'order.status_changed',
      payload: expect.objectContaining({ orderId: 5001, status: 'served' }),
    });
    expect(voucherListener).toHaveBeenCalledTimes(1);
    expect(voucherListener).toHaveBeenCalledWith({
      type: 'voucher_order.status_changed',
      payload: expect.objectContaining({ orderNo: 'VO9001', status: 'used' }),
    });
    // 非本机订阅的其它原生订单在同 Worker 上不得误投给本机订阅者
    await h.publishExternal(buildShardChannel(999), {
      event: 'order.status_changed',
      payload: {
        storeId: 999,
        orderId: 999999,
        sessionId: 3,
        status: 'served',
      },
    });
    await flush();
    expect(orderListener).toHaveBeenCalledTimes(1);
    expect(voucherListener).toHaveBeenCalledTimes(1);

    // 退订原生后释放引用，房间外事件不再进入本机处理
    unsubscribeOrder();
    unsubscribeVoucher();
    await h.service.onModuleDestroy();
  });

  it('分片开关关闭：发布与订阅完全走旧全局频道，且不启用本地活跃门店过滤', async () => {
    const h = await buildShardServiceHarness(false);
    expect(h.redisService.subscribe).toHaveBeenCalledWith(
      SCAN_ORDERING_REALTIME_CHANNEL,
      expect.any(Function),
    );
    h.service.publishOrderCreated({
      storeId: 999,
      orderId: 1,
      sessionId: null,
      status: 'pending',
      paymentStatus: 'unpaid',
      fulfillmentStatus: 'pending',
    });
    await flush();
    expect(h.redisService.publish.mock.calls[0]?.[0]).toBe(
      SCAN_ORDERING_REALTIME_CHANNEL,
    );

    // 未 acquire 任何本地门店引用时，非分片模式收到该门店消息仍正常分发（不做本地过滤）
    const legacyHandler = h.redisService.subscribe.mock.calls[0]?.[1] as (
      message: string,
    ) => void;
    legacyHandler(
      JSON.stringify({
        event: 'order.created',
        payload: { storeId: 888, orderId: 2, sessionId: null },
      }),
    );
    await flush();
    expect(h.emit).toHaveBeenCalledWith(
      'order.created',
      expect.objectContaining({ storeId: 888 }),
    );
    await h.service.onModuleDestroy();
  });
});

describe('ScanOrderingSubscriptionService 入房 ack 时序与权限隔离', () => {
  const buildSubHarness = (acquireImpl?: () => Promise<void>) => {
    const acquireStoreShardSubscription = jest.fn(
      acquireImpl ?? (() => Promise.resolve()),
    );
    const releaseStoreShardSubscription = jest.fn();
    const realtimeService = {
      storeRoom: (id: number) => `store:${id}`,
      spaceStoreRoom: (id: number) => `space-store:${id}`,
      orderRoom: (id: number) => `order:${id}`,
      acquireStoreShardSubscription,
      releaseStoreShardSubscription,
      trackSpaceStorePresence: jest.fn().mockResolvedValue(undefined),
      clearSpaceStorePresence: jest.fn().mockResolvedValue(undefined),
    } as unknown as ScanOrderingRealtimeService;
    const ensureCanAccess = jest.fn().mockResolvedValue(undefined);
    const service = new ScanOrderingSubscriptionService(
      {} as unknown as PrismaService,
      {
        ensureCanAccessStoreWithAnyPermission: ensureCanAccess,
      } as unknown as CommerceAccessService,
      realtimeService,
      {
        identityOf: () => ({ userId: 1, currentMembership: { storeId: 999 } }),
        toAuthenticatedUser: () => ({ id: 1 }),
      } as unknown as ScanOrderingSocketAuthService,
    );
    const onceHandlers = new Map<string, () => void>();
    const client = {
      id: 'sock-1',
      join: jest.fn().mockResolvedValue(undefined),
      once: jest.fn((event: string, cb: () => void) =>
        onceHandlers.set(event, cb),
      ),
    } as unknown as Socket;
    return {
      service,
      acquireStoreShardSubscription,
      releaseStoreShardSubscription,
      ensureCanAccess,
      client,
      onceHandlers,
    };
  };

  it('先 SUBSCRIBE 分片后 client.join 与返回成功 ack；订阅未完成前 join 不发生', async () => {
    let resolveShard!: () => void;
    const shardReady = new Promise<void>((resolve) => {
      resolveShard = resolve;
    });
    const h = buildSubHarness(() => shardReady);
    const invocationOrder: string[] = [];
    h.acquireStoreShardSubscription.mockImplementation(async () => {
      invocationOrder.push('shard-subscribe-start');
      await shardReady;
      invocationOrder.push('shard-subscribe-done');
    });
    (h.client.join as jest.Mock).mockImplementation(() => {
      invocationOrder.push('client-join');
      return Promise.resolve();
    });

    let ackResolved = false;
    const pending = (async () => {
      const value = await h.service.subscribeStore(h.client, { storeId: 999 });
      ackResolved = true;
      return value;
    })();
    await Promise.resolve();
    await Promise.resolve();
    expect(h.client.join).not.toHaveBeenCalled();
    expect(ackResolved).toBe(false);

    resolveShard();
    const result = await pending;
    expect(result).toEqual({ room: 'store:999', storeId: 999 });
    expect(invocationOrder).toEqual([
      'shard-subscribe-start',
      'shard-subscribe-done',
      'client-join',
    ]);
  });

  it('某门店权限被拒不影响同 socket 其它门店/类型房间独立订阅成功，且权限拒绝不订阅分片', async () => {
    const h = buildSubHarness();
    h.ensureCanAccess.mockRejectedValueOnce(
      new ForbiddenException('无权订阅该门店'),
    );
    await expect(
      h.service.subscribeStore(h.client, { storeId: 888 }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(h.acquireStoreShardSubscription).not.toHaveBeenCalledWith(888);

    const ok = await h.service.subscribeSpaceStore(h.client, { storeId: 999 });
    expect(ok).toEqual({ room: 'space-store:999', storeId: 999 });
    expect(h.client.join).toHaveBeenCalledWith('space-store:999');

    h.onceHandlers.get('disconnect')?.();
    expect(h.releaseStoreShardSubscription).toHaveBeenCalledWith(999);
  });
});
