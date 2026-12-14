// 营业详情统计（5 个周期）口径回归：改造后发「月桶 + 日桶 + 今日小时桶」三条 SQL，
// 周期汇总、环比与图表数据点全部在 Node 内滚动累加，必须与改造前逐项一致。
//
// 缓存改造：结果进 Redis（15s TTL），同一 storeId 在窗口内复用，
// 每个测试用例都通过 buildService() 创建新实例与独立 Redis mock 以避免缓存串扰。
import type { AuthenticatedUser } from '../../purely-profit/auth/strategies/jwt.strategy';
import { PrismaService } from '../../prisma/prisma.service';
import type { RedisService } from '../../redis/redis.service';
import { PulseMembershipAccessService } from './membership-access.service';
import { PulseMembershipAdminSalesStatsService } from './membership-admin-sales-stats.service';

/** 调用时刻固定为上海时间 2026-05-15 12:00（周五）。 */
const NOW = new Date('2026-05-15T04:00:00.000Z');

const bucket = (iso: string, sales: number, profit: number) => ({
  bucket: new Date(iso),
  sales,
  profit,
});

/**
 * 上海时区月桶（桶起点为 UTC 瞬间，按时间升序）。
 * 覆盖 2025-01 到 2026-05，每个月只一条。
 * - 2025-01（去年 1 月）：1900
 * - 2025-06（去年 6 月）：800
 * - 2025-12（去年 12 月）：700
 * - 2026-04（本年 4 月）：600
 * - 2026-05（本年 5 月）：1500（1500 = 日桶 05-01 + 05-09 + 05-10 + 05-14 + 05-15）
 */
const MONTHLY_BUCKETS = [
  bucket('2024-12-31T16:00:00.000Z', 1900, 190), // 2025-01
  bucket('2025-05-31T16:00:00.000Z', 800, 80), // 2025-06
  bucket('2025-11-30T16:00:00.000Z', 700, 70), // 2025-12
  bucket('2026-03-31T16:00:00.000Z', 600, 60), // 2026-04
  bucket('2026-04-30T16:00:00.000Z', 1500, 150), // 2026-05
];

/**
 * 上海时区日桶（桶起点为 UTC 瞬间，按时间升序，与 SQL ORDER BY 一致）。
 * 只覆盖上月 1 日至今（2026-04 至 2026-05-15）。
 * - 04-29（上月环比窗口）
 * - 04-30（上月起始）
 * - 05-01（本月起始）
 * - 05-09（周六）
 * - 05-10（周日，周起始）
 * - 05-14（昨日）
 * - 05-15（今日）
 */
const DAILY_BUCKETS = [
  bucket('2026-04-28T16:00:00.000Z', 100, 10), // 04-29
  bucket('2026-04-29T16:00:00.000Z', 500, 50), // 04-30
  bucket('2026-04-30T16:00:00.000Z', 300, 30), // 05-01
  bucket('2026-05-08T16:00:00.000Z', 100, 10), // 05-09
  bucket('2026-05-09T16:00:00.000Z', 200, 20), // 05-10
  bucket('2026-05-13T16:00:00.000Z', 400, 40), // 05-14
  bucket('2026-05-14T16:00:00.000Z', 500, 50), // 05-15
];

const HOURLY_BUCKETS = [
  bucket('2026-05-14T16:00:00.000Z', 111, 11), // 00:00 上海
  bucket('2026-05-14T17:00:00.000Z', 222, 22), // 01:00 上海
];

/**
 * 带 TTL 语义的 RedisService mock：`getJson` / `setJson` 共用一份内存表，
 * 是否过期按 `Date.now()` 判定，配合 jest 假定时器即可模拟 15s 缓存窗口。
 */
const createRedisMock = () => {
  const store = new Map<string, { value: unknown; expiresAt: number }>();

  return {
    getJson: jest.fn((key: string) => {
      const entry = store.get(key);
      if (!entry || entry.expiresAt <= Date.now()) {
        store.delete(key);
        return Promise.resolve(null);
      }
      return Promise.resolve(entry.value);
    }),
    setJson: jest.fn((key: string, value: unknown, ttlSeconds?: number) => {
      store.set(key, {
        value,
        expiresAt: Date.now() + (ttlSeconds ?? 0) * 1000,
      });
      return Promise.resolve();
    }),
  };
};

const buildService = () => {
  const prismaMock = {
    store: {
      findUnique: jest
        .fn()
        .mockResolvedValue({ id: 18, owner: { email: 'owner@example.com' } }),
    },
    $queryRaw: jest
      .fn()
      .mockImplementation(
        (_strings: TemplateStringsArray, ...values: unknown[]) =>
          values[0] === 'month'
            ? Promise.resolve(MONTHLY_BUCKETS)
            : values[0] === 'day'
              ? Promise.resolve(DAILY_BUCKETS)
              : Promise.resolve(HOURLY_BUCKETS),
      ),
  };
  const accessService = {
    canAccessAdminMember: jest.fn().mockResolvedValue(true),
  } as unknown as PulseMembershipAccessService;

  return {
    prismaMock,
    service: new PulseMembershipAdminSalesStatsService(
      prismaMock as unknown as PrismaService,
      accessService,
      createRedisMock() as unknown as RedisService,
    ),
  };
};

describe('PulseMembershipAdminSalesStatsService', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(NOW);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('五个周期只发三条分桶 SQL（月桶 + 日桶 + 今日小时桶）', async () => {
    const { service, prismaMock } = buildService();

    await service.getAdminMemberSalesStats(
      { sub: 1 } as unknown as AuthenticatedUser,
      18,
    );

    expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(3);
    expect(prismaMock.store.findUnique).toHaveBeenCalledTimes(1);
  });

  it('今日取小时桶，环比取昨日日桶', async () => {
    const { service } = buildService();

    const result = await service.getAdminMemberSalesStats(
      { sub: 1 } as unknown as AuthenticatedUser,
      18,
    );

    expect(result.today.dataPoints.map((point) => point.label)).toEqual([
      '00:00',
      '01:00',
    ]);
    expect(result.today.dataPoints.map((point) => point.salesFen)).toEqual([
      111, 222,
    ]);
    expect(result.today.totalSalesFen).toBe(333);
    expect(result.today.totalProfitFen).toBe(33);
    // 昨日日桶 05-14 = 400+40，环比 = (333-400)/400*100 = -16.75
    expect(result.today.salesGrowthPct).toBe(-16.75);
    expect(result.today.profitGrowthPct).toBe(-17.5);
  });

  it('本周从周日 00:00 起算，环比取上一周', async () => {
    const { service } = buildService();

    const result = await service.getAdminMemberSalesStats(
      { sub: 1 } as unknown as AuthenticatedUser,
      18,
    );

    // 本周 05-10(周日) ~ 05-15(今日)：05-10(200) + 05-14(400) + 05-15(500) = 1100
    expect(result.week.dataPoints.map((point) => point.label)).toEqual([
      '05/10',
      '05/14',
      '05/15',
    ]);
    expect(result.week.totalSalesFen).toBe(1100);
    expect(result.week.totalProfitFen).toBe(110);
    // 上周 05-03(周日) ~ 05-09(周六)：日桶中 05-09 = 100
    expect(result.week.salesGrowthPct).toBe(1000);
  });

  it('本月取自然月，环比取上一自然月', async () => {
    const { service } = buildService();

    const result = await service.getAdminMemberSalesStats(
      { sub: 1 } as unknown as AuthenticatedUser,
      18,
    );

    // 本月 05-01 ~ 05-15：05-01(300) + 05-09(100) + 05-10(200) + 05-14(400) + 05-15(500) = 1500
    expect(result.month.dataPoints.map((point) => point.label)).toEqual([
      '05/01',
      '05/09',
      '05/10',
      '05/14',
      '05/15',
    ]);
    expect(result.month.totalSalesFen).toBe(1500);
    expect(result.month.totalProfitFen).toBe(150);
    // 上月 = 月桶 2026-04 = 600，环比 = (1500-600)/600*100 = 150
    expect(result.month.salesGrowthPct).toBe(150);
  });

  it('本年用月桶展示，去年不含今年数据', async () => {
    const { service } = buildService();

    const result = await service.getAdminMemberSalesStats(
      { sub: 1 } as unknown as AuthenticatedUser,
      18,
    );

    // 本年 2026-01 ~ 2026-05：月桶中 2026-04(600) + 2026-05(1500) = 2100
    expect(result.year.dataPoints.map((point) => point.label)).toEqual([
      '4月',
      '5月',
    ]);
    expect(result.year.dataPoints.map((point) => point.salesFen)).toEqual([
      600, 1500,
    ]);
    expect(result.year.totalSalesFen).toBe(2100);
    // 去年 = 月桶 2025 全年：1900 + 800 + 700 = 3400
    // 环比 = (2100-3400)/3400*100 = -38.24
    expect(result.year.salesGrowthPct).toBe(-38.24);

    // 去年 2025-01 ~ 2025-12：月桶 2025-01(1900) + 2025-06(800) + 2025-12(700) = 3400
    expect(result.lastYear.dataPoints.map((point) => point.label)).toEqual([
      '1月',
      '6月',
      '12月',
    ]);
    expect(result.lastYear.dataPoints.map((point) => point.salesFen)).toEqual([
      1900, 800, 700,
    ]);
    expect(result.lastYear.totalSalesFen).toBe(3400);
    expect(result.lastYear.totalProfitFen).toBe(340);
    expect(result.lastYear.salesGrowthPct).toBeNull();
  });

  it('15s Redis 缓存命中后不再查 DB', async () => {
    const { service, prismaMock } = buildService();

    // 第一次调用：查 store + 3 路分桶
    await service.getAdminMemberSalesStats(
      { sub: 1 } as unknown as AuthenticatedUser,
      18,
    );
    const firstQueryCount = prismaMock.$queryRaw.mock.calls.length;
    expect(firstQueryCount).toBe(3);

    // 第二次调用：缓存命中，不再查 DB
    await service.getAdminMemberSalesStats(
      { sub: 1 } as unknown as AuthenticatedUser,
      18,
    );
    expect(prismaMock.$queryRaw.mock.calls.length).toBe(firstQueryCount);

    // 推进时间 16s，缓存过期后重新查 DB
    jest.advanceTimersByTime(16_000);
    await service.getAdminMemberSalesStats(
      { sub: 1 } as unknown as AuthenticatedUser,
      18,
    );
    expect(prismaMock.$queryRaw.mock.calls.length).toBe(firstQueryCount + 3);
  });
});
