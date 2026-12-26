import { SpaceBillingMode, SpaceSessionStatus } from '@prisma/client';
import { SpaceSessionLivePreviewPublisherService } from './space-session-live-preview-publisher.service';
import { buildSpaceLivePreviewBroadcastSnapshotKey } from '../../../redis/cache-keys';
import { createSpaceSessionRecord } from './space-session.spec-helpers';

const NOW = new Date(2026, 5, 4, 10, 30, 0).getTime();

/** 套餐会话样本：另计空间费，时间推进会按分钟改变金额 */
const makeSession = (
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  ...createSpaceSessionRecord(),
  startTime: new Date(NOW - 30 * 60 * 1000),
  billingMode: SpaceBillingMode.mixed,
  hourlyRate: 6000,
  voucherOrderId: 501,
  packageSpacePolicy: 'separately_timed',
  packageIncludedMinutes: 0,
  packageHourlyRateFen: 6000,
  packagePaidAmountFen: 39800,
  packageCostFen: 12000,
  packageNameSnapshot: '欢聚套餐',
  sessionItems: [],
  sessionRenewRecords: [],
  itemsCost: 0,
  ...overrides,
});

describe('SpaceSessionLivePreviewPublisherService', () => {
  let nowSpy: jest.SpyInstance;
  const prisma = {
    spaceSession: {
      findFirst: jest.fn(),
      findMany: jest.fn(),
    },
    clubVoucherOrder: {
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
    },
  };
  /** 模拟 Redis 上次广播签名存储 */
  const storedSignatures = new Map<string, string>();
  const redisService = {
    mget: jest.fn((keys: string[]) =>
      Promise.resolve(keys.map((key) => storedSignatures.get(key) ?? null)),
    ),
    executePipeline: jest.fn(
      (build: (pipeline: { set: (...args: unknown[]) => void }) => void) => {
        const writes: Array<[string, string, string, number]> = [];
        build({
          set: (...args: unknown[]) => {
            writes.push(args as [string, string, string, number]);
          },
        });
        writes.forEach(([key, value]) => storedSignatures.set(key, value));
        return Promise.resolve();
      },
    ),
  };
  const redisLockService = {
    acquireLock: jest.fn(),
    releaseLock: jest.fn(),
  };
  const realtimeService = {
    publishSpaceSessionLivePreview: jest.fn(),
    publishSpaceSessionLivePreviewBatch: jest.fn(),
    getOnlineSpaceStoreIds: jest.fn(),
  };
  // 原有断言默认走逐条旧路径；批量开关专项在文末 describe 内开启
  let batchEnabled = false;
  const configService = {
    get: jest.fn((key: string) =>
      key === 'space.spaceLivePreviewBatchEnabled' ? batchEnabled : undefined,
    ),
  };
  let service: SpaceSessionLivePreviewPublisherService;

  beforeEach(() => {
    jest.clearAllMocks();
    batchEnabled = false;
    storedSignatures.clear();
    nowSpy = jest.spyOn(Date, 'now').mockReturnValue(NOW);
    redisLockService.acquireLock.mockResolvedValue({
      resource: 'space:live-preview:tick',
      token: 'token',
      key: 'distributed-lock:space:live-preview:tick',
    });
    redisLockService.releaseLock.mockResolvedValue(undefined);
    prisma.clubVoucherOrder.findMany.mockResolvedValue([]);
    prisma.spaceSession.findFirst.mockResolvedValue(makeSession());
    realtimeService.getOnlineSpaceStoreIds.mockResolvedValue(null);
    service = new SpaceSessionLivePreviewPublisherService(
      prisma as never,
      redisService as never,
      redisLockService as never,
      realtimeService as never,
      configService as never,
    );
  });

  afterEach(() => {
    nowSpy.mockRestore();
  });

  it('业务写路径强制推送最新预览：只带展示字段与门店/会话/时点', async () => {
    await service.publishForSession(9, { force: true });

    expect(
      realtimeService.publishSpaceSessionLivePreview,
    ).toHaveBeenCalledTimes(1);
    const payload = realtimeService.publishSpaceSessionLivePreview.mock
      .calls[0][0] as Record<string, unknown>;
    expect(payload).toEqual(
      expect.objectContaining({
        storeId: 18,
        sessionId: 9,
        asOf: NOW,
        durationMinutes: expect.any(Number),
        durationLabel: expect.any(String),
        timeCost: expect.any(Number),
        itemsCost: 0,
        totalAmount: expect.any(Number),
      }),
    );
    expect(payload).not.toHaveProperty('guestPhone');
    expect(payload).not.toHaveProperty('sessionItems');
    expect(
      storedSignatures.get(buildSpaceLivePreviewBroadcastSnapshotKey(9)),
    ).toEqual(expect.any(String));
    expect(redisService.executePipeline).toHaveBeenCalledTimes(1);
  });

  it('复用事务内会话记录发布，不再二次回查数据库', async () => {
    await service.publishFromSessionRecord(makeSession({ id: 9 }) as never, {
      force: true,
    });

    expect(prisma.spaceSession.findFirst).not.toHaveBeenCalled();
    expect(realtimeService.publishSpaceSessionLivePreview).toHaveBeenCalledWith(
      expect.objectContaining({ storeId: 18, sessionId: 9, asOf: NOW }),
    );
  });

  it('会话已结账时静默跳过推送', async () => {
    prisma.spaceSession.findFirst.mockResolvedValueOnce(null);

    await service.publishForSession(9, { force: true });

    expect(
      realtimeService.publishSpaceSessionLivePreview,
    ).not.toHaveBeenCalled();
  });

  it('推送计算异常不向上抛出，避免影响已提交业务', async () => {
    prisma.spaceSession.findFirst.mockRejectedValueOnce(new Error('db down'));

    await expect(
      service.publishForSession(9, { force: true }),
    ).resolves.toBeUndefined();
    expect(
      realtimeService.publishSpaceSessionLivePreview,
    ).not.toHaveBeenCalled();
  });

  it('分钟任务未抢到全局锁时直接跳过（多实例防重复广播）', async () => {
    redisLockService.acquireLock.mockResolvedValueOnce(null);

    await expect(service.publishActiveSessionLivePreviews(NOW)).resolves.toBe(
      0,
    );

    expect(prisma.spaceSession.findMany).not.toHaveBeenCalled();
    expect(
      realtimeService.publishSpaceSessionLivePreview,
    ).not.toHaveBeenCalled();
  });

  it('无活跃会话的门店/全局不计算也不推送', async () => {
    prisma.spaceSession.findMany.mockResolvedValueOnce([]);

    await expect(service.publishActiveSessionLivePreviews(NOW)).resolves.toBe(
      0,
    );

    expect(
      realtimeService.publishSpaceSessionLivePreview,
    ).not.toHaveBeenCalled();
    expect(redisLockService.releaseLock).toHaveBeenCalledTimes(1);
  });

  it('分钟任务候选仅包含活跃套餐会话（普通计时/纯消费不参与）', async () => {
    prisma.spaceSession.findMany.mockResolvedValueOnce([]);

    await service.publishActiveSessionLivePreviews(NOW);

    const firstCall = prisma.spaceSession.findMany.mock.calls[0][0] as {
      where: Record<string, unknown>;
    };
    expect(firstCall.where).toEqual(
      expect.objectContaining({
        status: SpaceSessionStatus.active,
        space: { deletedAt: null },
        OR: [
          { voucherOrderId: { not: null } },
          { packageSpacePolicy: { not: null } },
        ],
      }),
    );
  });

  it('非套餐会话不推送实时预览（前端不消费普通会话的 livePreview）', async () => {
    prisma.spaceSession.findFirst.mockResolvedValueOnce(
      makeSession({
        voucherOrderId: null,
        packageSpacePolicy: null,
        packageNameSnapshot: null,
      }),
    );

    await service.publishForSession(9, { force: true });
    await service.publishFromSessionRecord(
      makeSession({
        id: 10,
        voucherOrderId: null,
        packageSpacePolicy: null,
      }) as never,
      { force: true },
    );

    expect(
      realtimeService.publishSpaceSessionLivePreview,
    ).not.toHaveBeenCalled();
  });

  it('无在线空间订阅门店时分钟任务直接跳过，不查询会话', async () => {
    realtimeService.getOnlineSpaceStoreIds.mockResolvedValueOnce([]);

    await expect(service.publishActiveSessionLivePreviews(NOW)).resolves.toBe(
      0,
    );

    expect(prisma.spaceSession.findMany).not.toHaveBeenCalled();
    expect(redisLockService.releaseLock).toHaveBeenCalled();
  });

  it('分钟任务只筛选存在在线订阅的门店', async () => {
    realtimeService.getOnlineSpaceStoreIds.mockResolvedValueOnce([18]);
    const session9 = makeSession({ id: 9, storeId: 18 });
    prisma.spaceSession.findMany.mockResolvedValue([session9]);

    await service.publishActiveSessionLivePreviews(NOW);

    const firstCall = prisma.spaceSession.findMany.mock.calls[0][0] as {
      where: Record<string, unknown>;
    };
    expect(firstCall.where).toEqual(
      expect.objectContaining({ storeId: { in: [18] } }),
    );
  });

  it('分钟任务按门店隔离推送、金额未变不重复推、变化才推', async () => {
    const session9 = makeSession({ id: 9, storeId: 18 });
    const session10 = makeSession({ id: 10, storeId: 19 });
    prisma.spaceSession.findMany.mockResolvedValue([session9, session10]);

    const first = await service.publishActiveSessionLivePreviews(NOW);
    expect(first).toBe(2);
    expect(realtimeService.publishSpaceSessionLivePreview).toHaveBeenCalledWith(
      expect.objectContaining({ storeId: 18, sessionId: 9 }),
    );
    expect(realtimeService.publishSpaceSessionLivePreview).toHaveBeenCalledWith(
      expect.objectContaining({ storeId: 19, sessionId: 10 }),
    );
    // 批量 Redis：每个门店一次 MGET / 一次 pipeline，而不是逐会话 RTT
    expect(redisService.mget).toHaveBeenCalledTimes(2);
    expect(redisService.executePipeline).toHaveBeenCalledTimes(2);

    // 缓存上次广播签名：下一分钟金额未变，不再重复广播
    realtimeService.publishSpaceSessionLivePreview.mockClear();
    const second = await service.publishActiveSessionLivePreviews(NOW);
    expect(second).toBe(0);
    expect(
      realtimeService.publishSpaceSessionLivePreview,
    ).not.toHaveBeenCalled();

    // 仅会话 9 需要更新（签名缺失视为已变化）：只推会话 9，不连带重推会话 10
    storedSignatures.delete(buildSpaceLivePreviewBroadcastSnapshotKey(9));
    const third = await service.publishActiveSessionLivePreviews(NOW);
    expect(third).toBe(1);
    expect(
      realtimeService.publishSpaceSessionLivePreview,
    ).toHaveBeenCalledTimes(1);
    expect(realtimeService.publishSpaceSessionLivePreview).toHaveBeenCalledWith(
      expect.objectContaining({ storeId: 18, sessionId: 9 }),
    );
    expect(redisLockService.releaseLock).toHaveBeenCalled();
  });

  it('同门店多个券会话只做一次券事实批量查询，不产生 N+1', async () => {
    const sessionA = makeSession({
      id: 9,
      storeId: 18,
      prepaidVoucherCode: 'VC-1',
    });
    const sessionB = makeSession({
      id: 10,
      storeId: 18,
      prepaidVoucherCode: 'VC-2',
    });
    prisma.spaceSession.findMany.mockResolvedValue([sessionA, sessionB]);
    prisma.clubVoucherOrder.findMany.mockResolvedValueOnce([
      {
        voucherCode: 'VC-1',
        productName: '套餐券 A',
        productPrice: 3900,
        productCostPrice: 1000,
      },
      {
        voucherCode: 'VC-2',
        productName: '套餐券 B',
        productPrice: 3900,
        productCostPrice: 1000,
      },
    ]);

    await service.publishActiveSessionLivePreviews(NOW);

    expect(prisma.clubVoucherOrder.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.clubVoucherOrder.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { storeId: 18, voucherCode: { in: ['VC-1', 'VC-2'] } },
      }),
    );
    expect(prisma.clubVoucherOrder.findFirst).not.toHaveBeenCalled();
  });

  it('只加载活跃套餐会话候选（一次查询含关联数据）', async () => {
    prisma.spaceSession.findMany.mockResolvedValueOnce([]);

    await service.publishActiveSessionLivePreviews(NOW);

    expect(prisma.spaceSession.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.spaceSession.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: SpaceSessionStatus.active,
          space: { deletedAt: null },
        }),
        include: expect.any(Object),
      }),
    );
  });

  it('分钟任务时间推进导致金额变化时推送新值', async () => {
    const session9 = makeSession({ id: 9, storeId: 18 });
    prisma.spaceSession.findMany.mockResolvedValue([session9]);

    await service.publishActiveSessionLivePreviews(NOW);
    const firstPayload = realtimeService.publishSpaceSessionLivePreview.mock
      .calls[0][0] as {
      totalAmount: number;
    };
    realtimeService.publishSpaceSessionLivePreview.mockClear();

    // 下一分钟时间推进：普通计时金额增加（时长 +1 分钟）
    const nextMinute = NOW + 60_000;
    const published =
      await service.publishActiveSessionLivePreviews(nextMinute);
    expect(published).toBe(1);
    const secondPayload = realtimeService.publishSpaceSessionLivePreview.mock
      .calls[0][0] as {
      asOf: number;
      totalAmount: number;
    };
    expect(secondPayload.asOf).toBe(nextMinute);
    expect(secondPayload.totalAmount).toBeGreaterThan(firstPayload.totalAmount);
  });

  it('调度参数透传：锁 TTL 与单轮预算由调用方按周期传入', async () => {
    prisma.spaceSession.findMany.mockResolvedValueOnce([]);

    await service.publishActiveSessionLivePreviews(NOW, {
      budgetMs: 25_000,
      lockTtlSeconds: 60,
    });

    expect(redisLockService.acquireLock).toHaveBeenCalledWith(
      'space:live-preview:tick',
      { ttlSeconds: 60 },
    );
  });

  describe('批量预览开关', () => {
    const seedManySessions = (count: number): void => {
      const sessions = Array.from({ length: count }, (_, index) =>
        makeSession({ id: 100 + index, storeId: 18 }),
      );
      prisma.spaceSession.findMany.mockReset();
      prisma.spaceSession.findMany.mockResolvedValue(sessions);
    };

    it('开关开启：单门店 N 个变更会话只调 1 次批量发布，并正常写回签名', async () => {
      batchEnabled = true;
      seedManySessions(20);

      const published = await service.publishActiveSessionLivePreviews(NOW);

      expect(published).toBe(20);
      expect(
        realtimeService.publishSpaceSessionLivePreviewBatch,
      ).toHaveBeenCalledTimes(1);
      const [storeId, items] =
        realtimeService.publishSpaceSessionLivePreviewBatch.mock.calls[0];
      expect(storeId).toBe(18);
      expect(items).toHaveLength(20);
      expect(
        realtimeService.publishSpaceSessionLivePreview,
      ).not.toHaveBeenCalled();
      expect(redisService.executePipeline).toHaveBeenCalledTimes(1);
      expect(
        storedSignatures.get(buildSpaceLivePreviewBroadcastSnapshotKey(100)),
      ).toEqual(expect.any(String));

      // 第二轮无变更：批量发布也不触发
      await service.publishActiveSessionLivePreviews(NOW);
      expect(
        realtimeService.publishSpaceSessionLivePreviewBatch,
      ).toHaveBeenCalledTimes(1);
    });

    it('开关关闭：回退逐条 publishSpaceSessionLivePreview，不调批量方法', async () => {
      batchEnabled = false;
      seedManySessions(5);

      await service.publishActiveSessionLivePreviews(NOW);

      expect(
        realtimeService.publishSpaceSessionLivePreviewBatch,
      ).not.toHaveBeenCalled();
      expect(
        realtimeService.publishSpaceSessionLivePreview,
      ).toHaveBeenCalledTimes(5);
    });

    it('写路径单会话推送不受批量开关影响，仍走原单条接口', async () => {
      batchEnabled = true;
      await service.publishForSession(9, { force: true });
      expect(
        realtimeService.publishSpaceSessionLivePreview,
      ).toHaveBeenCalledTimes(1);
      expect(
        realtimeService.publishSpaceSessionLivePreviewBatch,
      ).not.toHaveBeenCalled();
    });
  });
});
