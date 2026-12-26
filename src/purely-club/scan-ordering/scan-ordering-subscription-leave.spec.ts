/**
 * unsubscribe.room 退房与按房间去重门店引用追踪单测：
 * 退房释放分片引用与空间 presence、重复订阅不重复 acquire、断连不重复释放、无权限越权放大。
 */
import type { Socket } from 'socket.io';
import { ScanOrderingSubscriptionService } from './scan-ordering-subscription.service';
import { SocketRoomStoreTracker } from './scan-ordering-socket-store-tracker';
import type { PrismaService } from '../../prisma/prisma.service';
import type { CommerceAccessService } from '../../purely-profit/commerce/commerce-access.service';
import type { ScanOrderingRealtimeService } from './scan-ordering-realtime.service';
import type { ScanOrderingSocketAuthService } from './scan-ordering-socket-auth.service';

const buildHarness = () => {
  const acquireStoreShardSubscription = jest.fn(() => Promise.resolve());
  const releaseStoreShardSubscription = jest.fn();
  const realtimeService = {
    storeRoom: (id: number) => `store:${id}`,
    spaceStoreRoom: (id: number) => `space-store:${id}`,
    selfOrderingStoreRoom: (id: number) => `self-ordering-store:${id}`,
    orderRoom: (id: number) => `order:${id}`,
    acquireStoreShardSubscription,
    releaseStoreShardSubscription,
    trackSpaceStorePresence: jest.fn(() => Promise.resolve()),
    clearSpaceStorePresence: jest.fn(() => Promise.resolve()),
  } as unknown as ScanOrderingRealtimeService;
  const ensureCanAccess = jest.fn(() => Promise.resolve());
  const prisma = {
    scanOrders: {
      findFirst: jest.fn(() => Promise.resolve({ id: 700, storeId: 999 })),
    },
  } as unknown as PrismaService;
  const service = new ScanOrderingSubscriptionService(
    prisma,
    {
      ensureCanAccessStoreWithAnyPermission: ensureCanAccess,
    } as unknown as CommerceAccessService,
    realtimeService,
    {
      identityOf: () => ({ userId: 1, currentMembership: { storeId: 999 } }),
      toAuthenticatedUser: () => ({ id: 1 }),
    } as unknown as ScanOrderingSocketAuthService,
  );

  const socketRooms = new Set<string>();
  const onceHandlers = new Map<string, () => void>();
  const client = {
    id: 'sock-leave-1',
    join: jest.fn((room: string) => {
      socketRooms.add(room);
      return Promise.resolve();
    }),
    leave: jest.fn((room: string) => {
      socketRooms.delete(room);
      return Promise.resolve();
    }),
    once: jest.fn((event: string, cb: () => void) => {
      onceHandlers.set(event, cb);
    }),
  } as unknown as Socket;

  return {
    service,
    client,
    socketRooms,
    onceHandlers,
    acquireStoreShardSubscription,
    releaseStoreShardSubscription,
    realtimeService,
    ensureCanAccess,
  };
};

describe('SocketRoomStoreTracker', () => {
  it('同一房间引用计数配对：首次 add 返回 true，非末次 remove 返回 undefined', () => {
    const tracker = new SocketRoomStoreTracker();
    expect(tracker.add('s1', 'store:1', 1)).toBe(true);
    expect(tracker.add('s1', 'store:1', 1)).toBe(false);
    expect(tracker.remove('s1', 'store:1')).toBeUndefined();
    expect(tracker.remove('s1', 'store:1')).toBe(1);
    expect(tracker.remove('s1', 'store:1')).toBeUndefined();
  });
});

describe('ScanOrderingSubscriptionService leaveRoom', () => {
  it('退房调用 client.leave 并精确释放分片引用与空间 presence，之后不再受该房间推送影响', async () => {
    const h = buildHarness();
    const ack = await h.service.subscribeSpaceStore(h.client, { storeId: 999 });
    expect(h.socketRooms.has('space-store:999')).toBe(true);
    expect(h.acquireStoreShardSubscription).toHaveBeenCalledTimes(1);

    const result = await h.service.leaveRoom(h.client, { room: ack.room });
    expect(result).toEqual({ room: 'space-store:999' });
    expect(h.client.leave).toHaveBeenCalledWith('space-store:999');
    expect(h.socketRooms.has('space-store:999')).toBe(false);
    expect(h.releaseStoreShardSubscription).toHaveBeenCalledWith(999);
    expect(h.releaseStoreShardSubscription).toHaveBeenCalledTimes(1);
    expect(h.realtimeService.clearSpaceStorePresence).toHaveBeenCalledWith(
      999,
      'sock-leave-1',
    );

    // 断连兜底清理不应重复释放已退房的引用
    h.onceHandlers.get('disconnect')?.();
    expect(h.releaseStoreShardSubscription).toHaveBeenCalledTimes(1);
  });

  it('同一 socket 重复订阅同一房间只 acquire 一次；leave 退房后断连不重复释放，其它房间不受影响', async () => {
    const h = buildHarness();
    await h.service.subscribeStore(h.client, { storeId: 999 });
    await h.service.subscribeStore(h.client, { storeId: 999 });
    await h.service.subscribeStore(h.client, { storeId: 888 });

    expect(h.acquireStoreShardSubscription).toHaveBeenCalledTimes(2);
    expect(h.acquireStoreShardSubscription).toHaveBeenCalledWith(999);
    expect(h.acquireStoreShardSubscription).toHaveBeenCalledWith(888);

    // leaveRoom 是单引用退房：Hub 对同一房间 key 只发 1 次 subscribe，因此按 1 次 leave 语义验证
    await h.service.leaveRoom(h.client, { room: 'store:999' });
    // 第 1 次 leave 后仍保留第 2 次重复订阅引用（count 从 2 减到 1）
    expect(h.releaseStoreShardSubscription).not.toHaveBeenCalledWith(999);

    h.onceHandlers.get('disconnect')?.();
    // 断连释放剩余：store:999 剩余 1 次 + store:888 1 次，共再释放 2 次
    expect(h.releaseStoreShardSubscription).toHaveBeenCalledTimes(2);
    expect(h.releaseStoreShardSubscription).toHaveBeenCalledWith(999);
    expect(h.releaseStoreShardSubscription).toHaveBeenCalledWith(888);
  });

  it('Hub 正常路径（每房间 1 次 subscribe）下 leave 后立即释放分片引用且不再占用分片', async () => {
    const h = buildHarness();
    await h.service.subscribeStore(h.client, { storeId: 999 });
    await h.service.leaveRoom(h.client, { room: 'store:999' });
    expect(h.releaseStoreShardSubscription).toHaveBeenCalledTimes(1);
    expect(h.releaseStoreShardSubscription).toHaveBeenCalledWith(999);

    h.onceHandlers.get('disconnect')?.();
    expect(h.releaseStoreShardSubscription).toHaveBeenCalledTimes(1);
  });

  it('退房不做入房权限拦截（即使权限服务会拒绝也不调用权限服务），空房间名安全忽略', async () => {
    const h = buildHarness();
    h.ensureCanAccess.mockRejectedValue(new Error('no permission'));
    await h.service.leaveRoom(h.client, { room: 'store:999' });
    expect(h.client.leave).toHaveBeenCalledWith('store:999');
    expect(h.ensureCanAccess).not.toHaveBeenCalled();

    await h.service.leaveRoom(h.client, { room: '   ' });
    expect(h.client.leave).toHaveBeenCalledTimes(1);
  });

  it('先 SUBSCRIBE 分片后入房的时序在按房间去重后保持不变', async () => {
    const order: string[] = [];
    const h = buildHarness();
    h.acquireStoreShardSubscription.mockImplementation(() => {
      order.push('acquire');
      return Promise.resolve();
    });
    (h.client.join as jest.Mock).mockImplementation((room: string) => {
      order.push(`join:${room}`);
      return Promise.resolve();
    });
    await h.service.subscribeStore(h.client, { storeId: 999 });
    expect(order).toEqual(['acquire', 'join:store:999']);
  });
});
