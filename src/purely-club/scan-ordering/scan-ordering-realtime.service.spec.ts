import { Test, TestingModule } from '@nestjs/testing';
import type { Namespace } from 'socket.io';
import { RedisService } from '../../redis/redis.service';
import {
  SCAN_ORDERING_NAMESPACE,
  ScanOrderingRealtimeService,
} from './scan-ordering-realtime.service';

/**
 * 等待 fire-and-forget 的 publishAsync / dispatchWhenSocketIoReady 完成。
 */
const flush = (): Promise<void> =>
  new Promise((resolve) => setImmediate(resolve));

/**
 * 扫码点餐实时事件链路测试：
 * - 发布：publishOrderCreated / publishOrderStatusChanged → Redis 频道（JSON { event, payload }）
 * - 分发：Redis 消息 → store / order / session Socket.IO 房间 + 原生订单订阅者
 * - 防护：无效 id 不广播、非法 JSON 不抛错
 */
describe('ScanOrderingRealtimeService', () => {
  let service: ScanOrderingRealtimeService;

  const redisService = {
    publish: jest.fn(),
    subscribe: jest.fn(),
    checkReadiness: jest.fn(),
  };

  const emit = jest.fn();
  const namespace = {
    to: jest.fn(() => ({ local: { emit } })),
  } as unknown as Namespace;

  beforeEach(async () => {
    jest.clearAllMocks();
    redisService.publish.mockResolvedValue(1);
    redisService.subscribe.mockImplementation(() => () => Promise.resolve());
    redisService.checkReadiness.mockResolvedValue(undefined);
    (namespace.to as jest.Mock).mockReturnValue({ local: { emit } });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ScanOrderingRealtimeService,
        { provide: RedisService, useValue: redisService },
      ],
    }).compile();
    service = module.get<ScanOrderingRealtimeService>(
      ScanOrderingRealtimeService,
    );
    await service.onModuleInit();
    service.bindNamespace(namespace);
    service.markSocketIoAdapterReady();
  });

  afterEach(async () => {
    await service.onModuleDestroy();
  });

  const orderCreatedPayload = {
    storeId: 11,
    orderId: 100,
    sessionId: 55,
    status: 'pending_payment',
    paymentStatus: 'unpaid',
    fulfillmentStatus: 'preparing',
  };

  // ──────────────────────────────────────────────────────────────
  // 常量
  // ──────────────────────────────────────────────────────────────

  it('扫码点餐 namespace 为 /scan-ordering', () => {
    expect(SCAN_ORDERING_NAMESPACE).toBe('/scan-ordering');
  });

  // ──────────────────────────────────────────────────────────────
  // Redis 发布
  // ──────────────────────────────────────────────────────────────

  it('publishOrderCreated 发布到扫码点餐 Redis 频道，消息体为 { event, payload } JSON', async () => {
    service.publishOrderCreated(orderCreatedPayload);
    await flush();

    expect(redisService.publish).toHaveBeenCalledTimes(1);
    expect(redisService.publish).toHaveBeenCalledWith(
      'purelyprofit:scan-ordering:realtime:v1',
      JSON.stringify({ event: 'order.created', payload: orderCreatedPayload }),
    );
  });

  it('publishOrderStatusChanged 发布到同一 Redis 频道', async () => {
    service.publishOrderStatusChanged({
      storeId: 11,
      orderId: 100,
      sessionId: 55,
      status: 'preparing',
      paymentStatus: 'paid',
      fulfillmentStatus: 'preparing',
    });
    await flush();

    expect(redisService.publish).toHaveBeenCalledWith(
      'purelyprofit:scan-ordering:realtime:v1',
      JSON.stringify({
        event: 'order.status_changed',
        payload: {
          storeId: 11,
          orderId: 100,
          sessionId: 55,
          status: 'preparing',
          paymentStatus: 'paid',
          fulfillmentStatus: 'preparing',
        },
      }),
    );
  });

  it('发布失败会重试，重试用尽后不抛错（仅记错误日志，不影响主流程）', async () => {
    jest.useFakeTimers();
    try {
      redisService.publish.mockRejectedValue(new Error('redis down'));
      const errorSpy = jest
        .spyOn(service['logger'], 'error')
        .mockImplementation(() => undefined);

      expect(() =>
        service.publishOrderCreated(orderCreatedPayload),
      ).not.toThrow();

      // 退避总时长约 1.4s，推进定时器让重试全部走完
      await jest.advanceTimersByTimeAsync(2_000);

      // 首次 + 3 次重试
      expect(redisService.publish).toHaveBeenCalledTimes(4);
      expect(errorSpy).toHaveBeenCalled();
      errorSpy.mockRestore();
    } finally {
      jest.useRealTimers();
    }
  });

  it('Redis 短暂抖动：第二次发布成功后事件不丢失，并留下重试成功日志', async () => {
    jest.useFakeTimers();
    try {
      redisService.publish
        .mockRejectedValueOnce(new Error('Connection is closed.'))
        .mockResolvedValueOnce(1);
      const warnSpy = jest
        .spyOn(service['logger'], 'warn')
        .mockImplementation(() => undefined);

      service.publishOrderStatusChanged({
        storeId: 1,
        orderId: 100,
        sessionId: null,
        status: 'rejected',
        paymentStatus: 'refunded',
        fulfillmentStatus: 'closed',
      } as never);

      await jest.advanceTimersByTimeAsync(2_000);

      expect(redisService.publish).toHaveBeenCalledTimes(2);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('重试后成功'),
      );
      warnSpy.mockRestore();
    } finally {
      jest.useRealTimers();
    }
  });

  // ──────────────────────────────────────────────────────────────
  // Redis → Socket.IO 房间分发
  // ──────────────────────────────────────────────────────────────

  it('order.created 消息分发给 store 与 session 房间（不发 order 房间）', async () => {
    const handler = redisService.subscribe.mock.calls[0][1];
    handler(
      JSON.stringify({ event: 'order.created', payload: orderCreatedPayload }),
    );
    await flush();

    expect(namespace.to).toHaveBeenCalledWith('store:11');
    expect(namespace.to).toHaveBeenCalledWith('session:55');
    expect(namespace.to).not.toHaveBeenCalledWith('order:100');
    expect(emit).toHaveBeenCalledWith('order.created', orderCreatedPayload);
  });

  it('order.status_changed 消息分发给 store/order/session 三个房间', async () => {
    const handler = redisService.subscribe.mock.calls[0][1];
    handler(
      JSON.stringify({
        event: 'order.status_changed',
        payload: {
          storeId: 11,
          orderId: 100,
          sessionId: 55,
          status: 'served',
        },
      }),
    );
    await flush();

    expect(namespace.to).toHaveBeenCalledWith('store:11');
    expect(namespace.to).toHaveBeenCalledWith('order:100');
    expect(namespace.to).toHaveBeenCalledWith('session:55');
    expect(emit).toHaveBeenCalledWith(
      'order.status_changed',
      expect.objectContaining({ orderId: 100, status: 'served' }),
    );
  });

  it('无效 storeId/orderId/sessionId 不触发房间分发（防脏数据广播）', async () => {
    const handler = redisService.subscribe.mock.calls[0][1];
    handler(
      JSON.stringify({
        event: 'order.created',
        payload: {
          storeId: 'bad',
          orderId: -1,
          sessionId: 0,
          status: 'pending_payment',
        },
      }),
    );
    await flush();

    expect(namespace.to).not.toHaveBeenCalled();
  });

  it('无效 JSON 消息不抛错（仅记录错误日志）', async () => {
    const handler = redisService.subscribe.mock.calls[0][1];
    const errorSpy = jest
      .spyOn(service['logger'], 'error')
      .mockImplementation(() => undefined);

    expect(() => handler('not-json{{{')).not.toThrow();
    await flush();

    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  // ──────────────────────────────────────────────────────────────
  // 原生订单订阅者（小程序端）
  // ──────────────────────────────────────────────────────────────

  it('order.status_changed 推送给该订单的原生订阅者', async () => {
    const listener = jest.fn();
    service.subscribeNativeOrder(100, listener);

    const handler = redisService.subscribe.mock.calls[0][1];
    handler(
      JSON.stringify({
        event: 'order.status_changed',
        payload: {
          storeId: 11,
          orderId: 100,
          sessionId: 55,
          status: 'served',
        },
      }),
    );
    await flush();

    expect(listener).toHaveBeenCalledWith({
      type: 'order.status_changed',
      payload: expect.objectContaining({ orderId: 100, status: 'served' }),
    });
  });

  // ──────────────────────────────────────────────────────────────
  // 空间会话结账完成（商家端空间管理实时刷新）
  // ──────────────────────────────────────────────────────────────

  const spaceSessionSettledPayload = {
    storeId: 11,
    sessionId: 9,
    spaceId: 7,
    spaceName: 'A11',
    totalAmount: -11,
    source: 'auto' as const,
    settledAt: '2026-11-18T04:53:30.000Z',
  };

  it('publishSpaceSessionSettled 发布 space_session.settled 到同一 Redis 频道', async () => {
    service.publishSpaceSessionSettled(spaceSessionSettledPayload);
    await flush();

    expect(redisService.publish).toHaveBeenCalledWith(
      'purelyprofit:scan-ordering:realtime:v1',
      JSON.stringify({
        event: 'space_session.settled',
        payload: spaceSessionSettledPayload,
      }),
    );
  });

  it('space_session.settled 只分发给 space-store 房间（不落 store/session 房间）', async () => {
    const handler = redisService.subscribe.mock.calls[0][1];
    handler(
      JSON.stringify({
        event: 'space_session.settled',
        payload: spaceSessionSettledPayload,
      }),
    );
    await flush();

    expect(namespace.to).toHaveBeenCalledWith('space-store:11');
    // 空间会话与扫码点餐会话是两套 ID 序列：同号点餐会话不能收到该事件
    expect(namespace.to).not.toHaveBeenCalledWith('session:9');
    expect(namespace.to).not.toHaveBeenCalledWith('store:11');
    expect(emit).toHaveBeenCalledWith(
      'space_session.settled',
      spaceSessionSettledPayload,
    );
  });

  it('publishSpaceSessionAutoCheckoutFailed 发布失败事件并只分发 space-store 房间', async () => {
    const failedPayload = {
      storeId: 11,
      sessionId: 9,
      spaceId: 7,
      spaceName: 'A11',
      reason: '倒计时尚未到期，不能自动结账',
      failedAt: '2026-11-18T04:53:30.000Z',
    };
    service.publishSpaceSessionAutoCheckoutFailed(failedPayload);
    await flush();

    expect(redisService.publish).toHaveBeenCalledWith(
      'purelyprofit:scan-ordering:realtime:v1',
      JSON.stringify({
        event: 'space_session.auto_checkout_failed',
        payload: failedPayload,
      }),
    );

    const handler = redisService.subscribe.mock.calls[0][1];
    handler(
      JSON.stringify({
        event: 'space_session.auto_checkout_failed',
        payload: failedPayload,
      }),
    );
    await flush();

    expect(namespace.to).toHaveBeenCalledWith('space-store:11');
    expect(namespace.to).not.toHaveBeenCalledWith('session:9');
    expect(emit).toHaveBeenCalledWith(
      'space_session.auto_checkout_failed',
      failedPayload,
    );
  });

  it('退订后不再收到该订单事件', async () => {
    const listener = jest.fn();
    const unsubscribe = service.subscribeNativeOrder(100, listener);
    unsubscribe();

    const handler = redisService.subscribe.mock.calls[0][1];
    handler(
      JSON.stringify({
        event: 'order.status_changed',
        payload: {
          storeId: 11,
          orderId: 100,
          sessionId: 55,
          status: 'served',
        },
      }),
    );
    await flush();

    expect(listener).not.toHaveBeenCalled();
  });
});
