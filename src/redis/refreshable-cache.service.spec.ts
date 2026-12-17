import type { ConfigService } from '@nestjs/config';
import { RefreshableCacheService } from './refreshable-cache.service';
import type { RedisService } from './redis.service';

type RedisMock = {
  get: jest.Mock;
  getJson: jest.Mock;
  setJson: jest.Mock;
  evalScript: jest.Mock;
};

function createMocks(): {
  redisService: RedisMock;
  service: RefreshableCacheService;
} {
  const redisService: RedisMock = {
    get: jest.fn(),
    getJson: jest.fn(),
    setJson: jest.fn(),
    evalScript: jest.fn(),
  };
  const configService = {
    get: jest.fn(() => 8),
  } as unknown as ConfigService;

  return {
    redisService,
    service: new RefreshableCacheService(
      redisService as unknown as RedisService,
      configService,
    ),
  };
}

describe('RefreshableCacheService 版本键', () => {
  it('未配置 versionKey 时沿用原缓存键，不额外读 Redis', async () => {
    const { redisService, service } = createMocks();
    redisService.getJson.mockResolvedValue({
      generatedAt: Date.now(),
      refreshAt: Date.now() + 60_000,
      data: { ok: true },
    });

    await expect(
      service.getOrLoadRefreshableJson({
        cacheKey: 'pulse:demo',
        taskKey: 'task:pulse:demo',
        ttlSeconds: 30,
        refreshAfterMs: 10_000,
        loadValue: jest.fn(),
      }),
    ).resolves.toEqual({ ok: true });

    expect(redisService.get).not.toHaveBeenCalled();
    expect(redisService.getJson).toHaveBeenCalledWith('pulse:demo');
  });

  it('配置 versionKey 时按键内版本读取缓存', async () => {
    const { redisService, service } = createMocks();
    redisService.get.mockResolvedValue('7');
    redisService.getJson.mockResolvedValue({
      generatedAt: Date.now(),
      refreshAt: Date.now() + 60_000,
      data: { ok: true },
    });

    await expect(
      service.getOrLoadRefreshableJson({
        cacheKey: 'pulse:demo',
        taskKey: 'task:pulse:demo',
        versionKey: 'pulse:demo:version',
        ttlSeconds: 30,
        refreshAfterMs: 10_000,
        loadValue: jest.fn(),
      }),
    ).resolves.toEqual({ ok: true });

    expect(redisService.get).toHaveBeenCalledWith('pulse:demo:version');
    expect(redisService.getJson).toHaveBeenCalledWith('pulse:demo:ver:7');
  });

  it('版本键缺省时按 v0 读取；未命中则回源并写回版本化键', async () => {
    const { redisService, service } = createMocks();
    redisService.getJson.mockResolvedValue(null);
    redisService.evalScript.mockResolvedValue(1);
    const loadValue = jest.fn().mockResolvedValue({ total: 1 });

    await expect(
      service.getOrLoadRefreshableJson({
        cacheKey: 'pulse:demo',
        taskKey: 'task:pulse:demo',
        versionKey: 'pulse:demo:version',
        ttlSeconds: 30,
        refreshAfterMs: 10_000,
        loadValue,
      }),
    ).resolves.toEqual({ total: 1 });

    expect(loadValue).toHaveBeenCalledTimes(1);
    expect(redisService.getJson).toHaveBeenCalledWith('pulse:demo:ver:0');
    expect(redisService.evalScript).toHaveBeenCalledWith(
      expect.any(String),
      ['pulse:demo:ver:0'],
      expect.any(Array),
    );
  });

  it('版本号变化后命中新的键，旧版本数据不再被读取', async () => {
    const { redisService, service } = createMocks();
    redisService.get.mockResolvedValueOnce('8').mockResolvedValueOnce('9');
    redisService.getJson.mockResolvedValue(null);
    const loadValue = jest.fn().mockResolvedValue({ total: 1 });

    const options = {
      cacheKey: 'pulse:demo',
      taskKey: 'task:pulse:demo',
      versionKey: 'pulse:demo:version',
      ttlSeconds: 30,
      refreshAfterMs: 10_000,
      loadValue,
    };

    await service.getOrLoadRefreshableJson(options);
    await service.getOrLoadRefreshableJson(options);

    expect(redisService.getJson).toHaveBeenNthCalledWith(1, 'pulse:demo:ver:8');
    expect(redisService.getJson).toHaveBeenNthCalledWith(2, 'pulse:demo:ver:9');
  });
});

describe('RefreshableCacheService 后台刷新定时器', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  it('多次缓存命中只保留一个定时器，到点只刷新一次', async () => {
    const { redisService, service } = createMocks();
    const now = Date.now();
    redisService.getJson.mockResolvedValue({
      generatedAt: now,
      refreshAt: now + 10_000,
      data: { ok: true },
    });
    const loadValue = jest.fn().mockResolvedValue({ ok: false });
    const options = {
      cacheKey: 'pulse:demo',
      taskKey: 'task:pulse:demo',
      ttlSeconds: 30,
      refreshAfterMs: 10_000,
      loadValue,
    };

    await service.getOrLoadRefreshableJson(options);
    await service.getOrLoadRefreshableJson(options);
    await service.getOrLoadRefreshableJson(options);

    expect(jest.getTimerCount()).toBe(1);
    await jest.advanceTimersByTimeAsync(10_000);
    expect(loadValue).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('更早 refreshAt 到来时替换旧定时器', async () => {
    const { service } = createMocks();
    const now = Date.now();
    const later = jest.fn().mockResolvedValue(undefined);
    const earlier = jest.fn().mockResolvedValue(undefined);

    service.scheduleBackgroundRefresh('task:demo', now + 20_000, later);
    service.scheduleBackgroundRefresh('task:demo', now + 5_000, earlier);

    expect(jest.getTimerCount()).toBe(1);
    await jest.advanceTimersByTimeAsync(5_000);
    expect(earlier).toHaveBeenCalledTimes(1);
    expect(later).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(20_000);
    expect(later).not.toHaveBeenCalled();
  });

  it('已有更早或相同 refreshAt 时忽略后续调度', async () => {
    const { service } = createMocks();
    const now = Date.now();
    const first = jest.fn().mockResolvedValue(undefined);
    const second = jest.fn().mockResolvedValue(undefined);

    service.scheduleBackgroundRefresh('task:demo', now + 5_000, first);
    service.scheduleBackgroundRefresh('task:demo', now + 10_000, second);

    expect(jest.getTimerCount()).toBe(1);
    await jest.advanceTimersByTimeAsync(5_000);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
  });
});
