import { SpaceLivePreviewProcessor } from './space-live-preview.processor';
import { registerSpaceLivePreviewJob } from './queue-scheduler-profit.jobs';

describe('SpaceLivePreviewProcessor', () => {
  const publisher = {
    publishActiveSessionLivePreviews: jest.fn(),
  };
  const config = { get: jest.fn() };

  beforeEach(() => {
    jest.clearAllMocks();
    publisher.publishActiveSessionLivePreviews.mockResolvedValue(3);
  });

  it('按配置周期推导单轮预算与锁 TTL（默认 30s 周期）', async () => {
    config.get.mockReturnValue(30_000);
    const processor = new SpaceLivePreviewProcessor(
      publisher as never,
      config as never,
    );

    await expect(processor.process({} as never)).resolves.toBe(3);

    expect(publisher.publishActiveSessionLivePreviews).toHaveBeenCalledWith(
      expect.any(Number),
      { budgetMs: 25_000, lockTtlSeconds: 60 },
    );
  });

  it('调度周期更短时预算同步收紧（15s 周期）', async () => {
    config.get.mockReturnValue(15_000);
    const processor = new SpaceLivePreviewProcessor(
      publisher as never,
      config as never,
    );

    await processor.process({} as never);

    expect(publisher.publishActiveSessionLivePreviews).toHaveBeenCalledWith(
      expect.any(Number),
      { budgetMs: 10_000, lockTtlSeconds: 30 },
    );
  });

  it('配置缺失或过小时按键值兜底（最小 10s 周期）', async () => {
    config.get.mockReturnValue(1_000);
    const processor = new SpaceLivePreviewProcessor(
      publisher as never,
      config as never,
    );

    await processor.process({} as never);

    expect(publisher.publishActiveSessionLivePreviews).toHaveBeenCalledWith(
      expect.any(Number),
      { budgetMs: 5_000, lockTtlSeconds: 20 },
    );
  });
});

describe('registerSpaceLivePreviewJob', () => {
  const logger = { log: jest.fn(), warn: jest.fn() };
  const queue = {
    getRepeatableJobs: jest.fn(),
    removeRepeatableByKey: jest.fn(),
    add: jest.fn(),
  };

  beforeEach(() => {
    jest.clearAllMocks();
    queue.getRepeatableJobs.mockResolvedValue([
      { id: 'space-live-preview-tick', key: 'legacy-cron-key' },
      { id: 'other-job', key: 'other-key' },
    ]);
    queue.removeRepeatableByKey.mockResolvedValue(undefined);
    queue.add.mockResolvedValue(undefined);
  });

  it('关闭开关时不注册定时任务', async () => {
    const config = { get: jest.fn().mockReturnValue(false) };

    await registerSpaceLivePreviewJob(
      config as never,
      logger as never,
      queue as never,
    );

    expect(queue.add).not.toHaveBeenCalled();
    expect(queue.getRepeatableJobs).not.toHaveBeenCalled();
  });

  it('按配置周期注册 repeatable job，并清理历史 repeatable 记录', async () => {
    const config = {
      get: jest.fn((key: string) =>
        key === 'app.spaceLivePreviewEnabled' ? true : 30_000,
      ),
    };

    await registerSpaceLivePreviewJob(
      config as never,
      logger as never,
      queue as never,
    );

    expect(queue.removeRepeatableByKey).toHaveBeenCalledTimes(1);
    expect(queue.removeRepeatableByKey).toHaveBeenCalledWith('legacy-cron-key');
    expect(queue.add).toHaveBeenCalledWith('tick', undefined, {
      repeat: { every: 30_000 },
      jobId: 'space-live-preview-tick',
    });
  });

  it('配置周期低于 10s 时按 10s 兜底，避免异常高频调度', async () => {
    const config = {
      get: jest.fn((key: string) =>
        key === 'app.spaceLivePreviewEnabled' ? true : 1_000,
      ),
    };

    await registerSpaceLivePreviewJob(
      config as never,
      logger as never,
      queue as never,
    );

    expect(queue.add).toHaveBeenCalledWith('tick', undefined, {
      repeat: { every: 10_000 },
      jobId: 'space-live-preview-tick',
    });
  });

  it('清理历史 repeatable 失败时只告警，不阻断新任务注册', async () => {
    queue.getRepeatableJobs.mockRejectedValueOnce(new Error('redis down'));
    const config = {
      get: jest.fn((key: string) =>
        key === 'app.spaceLivePreviewEnabled' ? true : 30_000,
      ),
    };

    await registerSpaceLivePreviewJob(
      config as never,
      logger as never,
      queue as never,
    );

    expect(logger.warn).toHaveBeenCalled();
    expect(queue.add).toHaveBeenCalledTimes(1);
  });
});
