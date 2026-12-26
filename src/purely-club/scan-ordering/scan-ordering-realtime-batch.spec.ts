/**
 * 任务包 B 专项：空间预览批量 envelope 分块、PUBLISH 收敛、Worker 本地逐项展开
 * 与前端协议零变更、原生订阅者隔离、批量×分片开关 4 种组合矩阵。
 */
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import type { Namespace } from 'socket.io';
import { RedisService } from '../../redis/redis.service';
import { chunkSpaceLivePreviewItems } from './scan-ordering-realtime-batch.helper';
import { SCAN_ORDERING_REALTIME_CHANNEL } from './scan-ordering-realtime.shared';
import { buildShardChannel } from './scan-ordering-realtime-shard.helper';
import { ScanOrderingRealtimeService } from './scan-ordering-realtime.service';
import {
  SPACE_LIVE_PREVIEW_BATCH_EVENT,
  type SpaceSessionLivePreviewPayload,
} from './scan-ordering-realtime.types';

const flush = (): Promise<void> =>
  new Promise((resolve) => setImmediate(resolve));

const makePreviewItem = (
  sessionId: number,
  storeId = 11,
): SpaceSessionLivePreviewPayload => ({
  storeId,
  sessionId,
  asOf: 1_765_000_000_000 + sessionId,
  durationMinutes: 90,
  durationLabel: '1小时30分钟',
  timeCost: 15,
  itemsCost: 20,
  renewDeduction: 0,
  prepaidDeduction: 0,
  selfOrderDeduction: 0,
  voucherConsumption: 0,
  packageConsumption: 398,
  totalAmount: 35,
});

/** 按频道名精准路由的内存 Redis Pub/Sub 总线（同时支持 legacy subscribe 与 duplicate subscriber） */
class FakeRedisBus {
  readonly publish = jest.fn(
    (channel: string, message: string): Promise<number> => {
      let delivered = 0;
      for (const listener of this.legacyListeners.get(channel) ?? []) {
        listener(message);
        delivered += 1;
      }
      for (const sub of this.ioredisSubscribers) {
        if (!sub.channels.has(channel)) continue;
        for (const cb of sub.messageCallbacks) cb(channel, message);
        delivered += 1;
      }
      return Promise.resolve(delivered);
    },
  );

  readonly subscribe = jest.fn(
    (
      channel: string,
      listener: (message: string) => void,
    ): Promise<() => Promise<void>> => {
      const set = this.legacyListeners.get(channel) ?? new Set();
      set.add(listener);
      this.legacyListeners.set(channel, set);
      return Promise.resolve(() => {
        set.delete(listener);
        return Promise.resolve();
      });
    },
  );

  readonly legacyListeners = new Map<string, Set<(message: string) => void>>();
  readonly ioredisSubscribers: Array<{
    channels: Set<string>;
    messageCallbacks: Array<(channel: string, message: string) => void>;
    on: (event: string, cb: unknown) => unknown;
    subscribe: (...channels: string[]) => Promise<number>;
    unsubscribe: (channel: string) => Promise<number>;
    quit: () => Promise<string>;
    status: string;
  }> = [];

  duplicateSubscriber = (): FakeRedisBus['ioredisSubscribers'][number] => {
    const channels = new Set<string>();
    const messageCallbacks: Array<(ch: string, msg: string) => void> = [];
    const entry = {
      channels,
      messageCallbacks,
      status: 'ready',
      on: (_event: string, _cb: unknown) => {
        if (_event === 'message')
          messageCallbacks.push(_cb as (ch: string, msg: string) => void);
        return entry;
      },
      subscribe: (...chans: string[]) => {
        chans.forEach((c) => channels.add(c));
        return Promise.resolve(channels.size);
      },
      unsubscribe: (ch: string) => {
        channels.delete(ch);
        return Promise.resolve(channels.size);
      },
      quit: () => Promise.resolve('OK'),
    };
    this.ioredisSubscribers.push(entry);
    return entry;
  };
}

const buildService = async (bus: FakeRedisBus, shardedEnabled: boolean) => {
  const module: TestingModule = await Test.createTestingModule({
    providers: [
      ScanOrderingRealtimeService,
      {
        provide: RedisService,
        useValue: {
          publish: bus.publish,
          subscribe: bus.subscribe,
          getClient: () => ({ duplicate: () => bus.duplicateSubscriber() }),
        },
      },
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
  return service;
};

describe('空间预览批量 envelope', () => {
  it('chunkSpaceLivePreviewItems 按 100 条上限分块', () => {
    const items = Array.from({ length: 205 }, (_, i) => makePreviewItem(i + 1));
    const chunks = chunkSpaceLivePreviewItems(items);
    expect(chunks.map((chunk) => chunk.length)).toEqual([100, 100, 5]);
    expect(chunks.flat()).toEqual(items);
  });

  it('chunkSpaceLivePreviewItems 按体积上限分块，且超大单条独立成批不丢弃', () => {
    const items = Array.from({ length: 5 }, (_, i) => makePreviewItem(i + 1));
    const itemSize = Buffer.byteLength(JSON.stringify(items[0]), 'utf8');
    const chunks = chunkSpaceLivePreviewItems(items, 100, itemSize * 2 + 5);
    expect(chunks.map((chunk) => chunk.length)).toEqual([2, 2, 1]);

    const huge = makePreviewItem(999, 11);
    huge.durationLabel = 'x'.repeat(4096);
    const withHuge = chunkSpaceLivePreviewItems([items[0], huge], 100, 1024);
    expect(withHuge).toHaveLength(2);
    expect(withHuge[1]).toEqual([huge]);
  });

  it('发布批量：20 条 items 只产生 1 次 PUBLISH，envelope 带 storeId 与 items；超 100 条分块', async () => {
    const bus = new FakeRedisBus();
    const service = await buildService(bus, false);

    const items20 = Array.from({ length: 20 }, (_, i) =>
      makePreviewItem(i + 1),
    );
    service.publishSpaceSessionLivePreviewBatch(11, items20);
    await flush();

    expect(bus.publish).toHaveBeenCalledTimes(1);
    const [channel, raw] = bus.publish.mock.calls[0] as [string, string];
    expect(channel).toBe(SCAN_ORDERING_REALTIME_CHANNEL);
    const body = JSON.parse(raw) as {
      event: string;
      payload: { storeId: number; items: SpaceSessionLivePreviewPayload[] };
    };
    expect(body.event).toBe(SPACE_LIVE_PREVIEW_BATCH_EVENT);
    expect(body.payload).toEqual({ storeId: 11, items: items20 });

    bus.publish.mockClear();
    const items150 = Array.from({ length: 150 }, (_, i) =>
      makePreviewItem(i + 1),
    );
    service.publishSpaceSessionLivePreviewBatch(11, items150);
    await flush();
    expect(bus.publish).toHaveBeenCalledTimes(2);
    await service.onModuleDestroy();
  });

  it('Worker 收到批量消息：向 space-store emit N 次原单条事件，payload 逐字段一致，不进 session 房也不触发原生回调', async () => {
    const bus = new FakeRedisBus();
    const service = await buildService(bus, false);
    const emit = jest.fn();
    const to = jest.fn((_rooms: string[] | string) => ({ local: { emit } }));
    service.bindNamespace({ to } as unknown as Namespace);
    service.markSocketIoAdapterReady();
    const nativeOrderListener = jest.fn();
    service.subscribeNativeOrder(1, nativeOrderListener);

    const items = Array.from({ length: 20 }, (_, i) =>
      makePreviewItem(i + 1, 11),
    );
    await bus.publish(
      SCAN_ORDERING_REALTIME_CHANNEL,
      JSON.stringify({
        event: SPACE_LIVE_PREVIEW_BATCH_EVENT,
        payload: { storeId: 11, items },
      }),
    );
    await flush();

    expect(emit).toHaveBeenCalledTimes(20);
    for (let i = 0; i < 20; i += 1) {
      expect(to).toHaveBeenNthCalledWith(i + 1, ['space-store:11']);
      expect(emit).toHaveBeenNthCalledWith(
        i + 1,
        'space_session.live_preview',
        items[i],
      );
    }
    expect(nativeOrderListener).not.toHaveBeenCalled();
    await service.onModuleDestroy();
  });

  it('批量开关 × 分片开关 4 种组合：均按预期频道收发，前端只收到 N 条单条 live_preview', async () => {
    for (const shardedEnabled of [false, true]) {
      for (const batchEnabled of [true, false]) {
        await verifySwitchCombo(shardedEnabled, batchEnabled);
      }
    }
  });
});

async function verifySwitchCombo(
  shardedEnabled: boolean,
  batchEnabled: boolean,
): Promise<void> {
  const bus = new FakeRedisBus();
  const service = await buildService(bus, shardedEnabled);
  await service.acquireStoreShardSubscription(11);
  const emit = jest.fn();
  const to = jest.fn(() => ({ local: { emit } }));
  service.bindNamespace({ to } as unknown as Namespace);
  service.markSocketIoAdapterReady();

  const items = Array.from({ length: 5 }, (_, i) => makePreviewItem(i + 1, 11));
  if (batchEnabled) {
    service.publishSpaceSessionLivePreviewBatch(11, items);
  } else {
    for (const item of items) service.publishSpaceSessionLivePreview(item);
  }
  await flush();

  expect(bus.publish).toHaveBeenCalledTimes(batchEnabled ? 1 : 5);
  expect(bus.publish.mock.calls[0]?.[0]).toBe(
    shardedEnabled ? buildShardChannel(11) : SCAN_ORDERING_REALTIME_CHANNEL,
  );
  expect(emit).toHaveBeenCalledTimes(5);
  expect(emit.mock.calls.map(([event]) => event)).toEqual(
    Array(5).fill('space_session.live_preview'),
  );
  expect(emit.mock.calls.map(([, payload]) => payload)).toEqual(items);
  await service.onModuleDestroy();
}
