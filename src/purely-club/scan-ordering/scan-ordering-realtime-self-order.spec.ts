import { NativeRealtimeSubscriberRegistry } from './scan-ordering-realtime-native.helper';
import { shouldDispatchLocally } from './scan-ordering-realtime-shard.helper';
import { dispatchRealtimeMessage } from './scan-ordering-realtime-dispatch.helper';

describe('自助订单实时推送：原生订阅与分片本地过滤', () => {
  it('selfOrderSubscribers 独立索引，计入原生订阅总数且支持多监听者退订清理', () => {
    const counts: number[] = [];
    const registry = new NativeRealtimeSubscriberRegistry((total) =>
      counts.push(total),
    );
    const l1 = jest.fn();
    const l2 = jest.fn();
    const off1 = registry.subscribeSelfOrder('SF-1', l1);
    registry.subscribeSelfOrder('SF-1', l2);

    // notifyCountChange 按 Map.size（唯一 orderNo 数）计数，同一单两个监听器计 1 个订阅键
    expect(counts[counts.length - 1]).toBe(1);
    expect(registry.hasSelfOrderSubscriber('SF-1')).toBe(true);
    registry.publishSelfOrder('SF-1', { type: 'self_order.status_changed' });
    expect(l1).toHaveBeenCalledTimes(1);
    expect(l2).toHaveBeenCalledTimes(1);

    off1();
    expect(registry.hasSelfOrderSubscriber('SF-1')).toBe(true);
    registry.publishSelfOrder('SF-1', { type: 'self_order.status_changed' });
    expect(l1).toHaveBeenCalledTimes(1);
  });

  it('分片模式下本机无活跃门店但有本单原生订阅者时放行 self_order.status_changed，否则 O(1) 丢弃', () => {
    const baseInput = {
      shardedEnabled: true,
      message: {
        event: 'self_order.status_changed' as const,
        payload: { storeId: 7, orderNo: 'SF-1' },
      },
      hasLocalActiveStore: () => false,
      hasNativeOrderSubscriber: () => false,
      hasNativeVoucherSubscriber: () => false,
    };
    expect(
      shouldDispatchLocally({
        ...baseInput,
        hasNativeSelfOrderSubscriber: (no) => no === 'SF-1',
      }),
    ).toBe(true);
    expect(
      shouldDispatchLocally({
        ...baseInput,
        hasNativeSelfOrderSubscriber: () => false,
      }),
    ).toBe(false);
  });

  it('dispatchRealtimeMessage 只给原生自助订阅者投递自助状态，不把它放进 session 公共房间', async () => {
    const toMock = jest.fn().mockReturnValue({ local: { emit: jest.fn() } });
    const onNativeSelfOrderEvent = jest.fn();
    await dispatchRealtimeMessage(
      {
        event: 'self_order.status_changed' as const,
        payload: {
          storeId: 7,
          orderId: 10,
          orderNo: 'SF-1',
          sessionId: 101,
          settledAt: null,
          version: 2,
        },
      },
      {
        waitForAdapterReady: () => Promise.resolve(),
        getNamespace: () => ({ to: toMock }) as never,
        logger: { error: jest.fn(), warn: jest.fn(), log: jest.fn() } as never,
        onNativeOrderEvent: jest.fn(),
        onNativeVoucherOrderEvent: jest.fn(),
        onNativeSelfOrderEvent,
      },
    );

    const rooms = toMock.mock.calls[0][0] as string[];
    expect(rooms.some((room) => room.includes('session'))).toBe(false);
    expect(onNativeSelfOrderEvent).toHaveBeenCalledWith(
      'SF-1',
      expect.objectContaining({ type: 'self_order.status_changed' }),
    );
  });
});
