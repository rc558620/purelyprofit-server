// 客存原生 WS 会话状态机单测：串行 FIFO 防旧订阅覆盖、失败清旧房、ACK 闭环、关闭不泄漏
import { CustodyNativeWsSession } from './custody-native-ws-session';

const flushQueue = async (): Promise<void> => {
  for (let i = 0; i < 10; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

const createHarness = () => {
  const sent: Array<Record<string, unknown>> = [];
  const memberIdsByStore: Record<number, number | null> = {
    1: 101,
    2: 202,
  };
  const resolveDelays = new Map<number, Promise<void>>();
  const roomCallbacks = new Map<number, Array<(...args: unknown[]) => void>>();
  const unsubscribeSpies = new Map<number, jest.Mock>();

  const resolveMemberId = jest.fn().mockImplementation((storeId: number) => {
    const delay = resolveDelays.get(storeId);
    return (async () => {
      if (delay) await delay;
      return memberIdsByStore[storeId] ?? null;
    })();
  });
  const subscribeMemberRoom = jest
    .fn()
    .mockImplementation(
      (memberId: number, cb: (...args: unknown[]) => void) => {
        const list = roomCallbacks.get(memberId) ?? [];
        list.push(cb);
        roomCallbacks.set(memberId, list);
        const unsub = jest.fn();
        unsubscribeSpies.set(memberId, unsub);
        return unsub;
      },
    );
  const session = new CustodyNativeWsSession({
    send: (message) => sent.push(message),
    resolveMemberId,
    subscribeMemberRoom,
  });

  return {
    session,
    sent,
    resolveMemberId,
    resolveDelays,
    roomCallbacks,
    unsubscribeSpies,
    subscribeMemberRoom,
  };
};

describe('CustodyNativeWsSession', () => {
  it('A 慢 B 快两条订阅并发到达时严格 FIFO：最终停在最后发起的 B 店房间，A 已退订', async () => {
    let releaseSlowA!: () => void;
    const slowA = new Promise<void>((resolve) => {
      releaseSlowA = resolve;
    });
    const { session, sent, resolveDelays, subscribeMemberRoom } =
      createHarness();
    resolveDelays.set(1, slowA);

    session.subscribe(1);
    session.subscribe(2);
    // 模拟网络/DB 让 A 迟迟不返回
    await flushQueue();
    releaseSlowA();
    await flushQueue();

    expect(subscribeMemberRoom.mock.calls.map((c) => c[0])).toEqual([101, 202]);
    expect(sent.filter((m) => m.type === 'subscribed.custody-member')).toEqual([
      { type: 'subscribed.custody-member', storeId: 1, memberId: 101 },
      { type: 'subscribed.custody-member', storeId: 2, memberId: 202 },
    ]);
  });

  it('订阅目标店无会员档案时清掉旧店房间订阅，并下发带 storeId 的 NO_MEMBER_PROFILE 错误帧', async () => {
    const { session, sent, resolveMemberId, unsubscribeSpies, roomCallbacks } =
      createHarness();
    const memberMap: Record<number, number | null> = { 1: 101, 2: null };
    resolveMemberId.mockImplementation((storeId: number) =>
      Promise.resolve(memberMap[storeId] ?? null),
    );

    session.subscribe(1);
    await flushQueue();
    session.subscribe(2);
    await flushQueue();

    expect(unsubscribeSpies.get(101)).toHaveBeenCalledTimes(1);
    expect(sent.at(-1)).toEqual({
      type: 'error',
      code: 'NO_MEMBER_PROFILE',
      storeId: 2,
      message: '该门店未登记会员档案，无法接收客存通知',
    });
    // 即使旧房间回调残留触发，也不得再向已换房的连接推送旧店事件
    for (const cb of roomCallbacks.get(101) ?? []) {
      cb('custody.picked', { orderNo: 'OLD' });
    }
    expect(sent.filter((m) => m.type === 'custody.picked')).toHaveLength(0);
  });

  it('重复订阅同一门店不重复挂房间回调，但每次都会重发 ACK 供客户端确认', async () => {
    const { session, sent, subscribeMemberRoom } = createHarness();

    session.subscribe(1);
    session.subscribe(1);
    await flushQueue();

    expect(subscribeMemberRoom).toHaveBeenCalledTimes(1);
    const acks = sent.filter((m) => m.type === 'subscribed.custody-member');
    expect(acks).toHaveLength(2);
  });

  it('resolveMemberId 在飞期间连接关闭：关闭后返回的结果不挂订阅、不发 ACK', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { session, sent, resolveDelays, subscribeMemberRoom } =
      createHarness();
    resolveDelays.set(1, gate);

    session.subscribe(1);
    await flushQueue();
    session.close();
    release();
    await flushQueue();

    expect(subscribeMemberRoom).not.toHaveBeenCalled();
    expect(sent).toHaveLength(0);
  });

  it('ping/pong 即时响应且不经订阅队列，unsubscribe 串行清订阅', async () => {
    const { session, sent, unsubscribeSpies } = createHarness();

    session.handleRawMessage(JSON.stringify({ type: 'ping' }));
    expect(sent).toEqual([{ type: 'pong' }]);

    session.subscribe(1);
    await flushQueue();
    session.handleRawMessage(
      JSON.stringify({ type: 'unsubscribe.custody-member' }),
    );
    await flushQueue();
    expect(unsubscribeSpies.get(101)).toHaveBeenCalledTimes(1);
  });
});
