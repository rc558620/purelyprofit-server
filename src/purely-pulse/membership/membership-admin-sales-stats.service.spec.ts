// 营业详情统计（5 个周期）口径回归：发「月桶 + 日桶 + 昨日/今日小时桶 + 去年同期日桶」
// 四条 SQL（1 月 1 日无去年同期日桶时 3 条），周期汇总、同期环比与图表数据点
// 均在 Node 内滚动累加。
//
// 口径固定：
// - 周起始为上海时区周一 00:00（平台统一周口径）；
// - 环比统一为「当期已过时长 vs 上一周期同期」（等长窗口）。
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
 * - 2026-05（本年 5 月）：1500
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
 * 覆盖上月 1 日至今（2026-04-01 至 2026-05-15）。
 * - 04-05：上月同期窗口内（04-01 00:00 ~ 04-15 12:00）
 * - 04-20：上月同期窗口外（验证按天截断，不取整月）
 * - 05-01：本月起始
 * - 05-05：上周同期窗口内（05-04 00:00 ~ 05-08 12:00）
 * - 05-09（周六）/ 05-10（周日）：周一起算的本周与上周同期窗口都不应命中
 * - 05-14 / 05-15：本周与本月展示
 */
const DAILY_BUCKETS = [
  bucket('2026-04-04T16:00:00.000Z', 600, 60), // 04-05
  bucket('2026-04-19T16:00:00.000Z', 999, 99), // 04-20
  bucket('2026-04-30T16:00:00.000Z', 300, 30), // 05-01
  bucket('2026-05-04T16:00:00.000Z', 150, 15), // 05-05
  bucket('2026-05-08T16:00:00.000Z', 100, 10), // 05-09
  bucket('2026-05-09T16:00:00.000Z', 200, 20), // 05-10
  bucket('2026-05-13T16:00:00.000Z', 400, 40), // 05-14
  bucket('2026-05-14T16:00:00.000Z', 500, 50), // 05-15
];

/**
 * 小时桶覆盖「昨日 + 今日」：
 * - 昨日 00:00（400）用于今日同期环比（昨日 00:00~12:00）
 * - 今日 00:00 / 01:00 用于今日展示
 */
const HOURLY_BUCKETS = [
  bucket('2026-05-13T16:00:00.000Z', 400, 40), // 昨日 00:00 上海
  bucket('2026-05-14T16:00:00.000Z', 111, 11), // 今日 00:00 上海
  bucket('2026-05-14T17:00:00.000Z', 222, 22), // 今日 01:00 上海
];

/**
 * 去年同期被截断的最后一个自然月（2025-05-01 ~ 2025-05-15 12:00）日桶：
 * 仅 2025-05-10（250）落在窗口内。
 */
const YEAR_PARTIAL_DAILY_BUCKETS = [
  bucket('2025-05-09T16:00:00.000Z', 250, 25), // 2025-05-10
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
        (_strings: TemplateStringsArray, ...values: unknown[]) => {
          if (values[0] === 'month') {
            return Promise.resolve(MONTHLY_BUCKETS);
          }
          if (values[0] === 'hour') {
            return Promise.resolve(HOURLY_BUCKETS);
          }
          // 日桶两路：去年同期截断月（2025 年）与当期日桶（2026 年）
          const start = values[4];
          return start instanceof Date && start.getUTCFullYear() === 2025
            ? Promise.resolve(YEAR_PARTIAL_DAILY_BUCKETS)
            : Promise.resolve(DAILY_BUCKETS);
        },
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

  it('四个周期发四条分桶 SQL（月桶 + 日桶 + 昨日/今日小时桶 + 去年同期日桶）', async () => {
    const { service, prismaMock } = buildService();

    await service.getAdminMemberSalesStats(
      { sub: 1 } as unknown as AuthenticatedUser,
      18,
    );

    expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(4);
    expect(prismaMock.store.findUnique).toHaveBeenCalledTimes(1);
  });

  it('今日取小时桶，环比取昨日同时段小时桶', async () => {
    const { service } = buildService();

    const result = await service.getAdminMemberSalesStats(
      { sub: 1 } as unknown as AuthenticatedUser,
      18,
    );

    // 今日展示只取今日小时桶，不能把昨日小时桶混进数据点
    expect(result.today.dataPoints.map((point) => point.label)).toEqual([
      '00:00',
      '01:00',
    ]);
    expect(result.today.dataPoints.map((point) => point.salesFen)).toEqual([
      111, 222,
    ]);
    expect(result.today.totalSalesFen).toBe(333);
    expect(result.today.totalProfitFen).toBe(33);
    // 昨日同时段（00:00~12:00）小时桶 = 400+40，环比 = (333-400)/400*100 = -16.75
    expect(result.today.salesGrowthPct).toBe(-16.75);
    expect(result.today.profitGrowthPct).toBe(-17.5);
  });

  it('本周从周一 00:00 起算，环比取上周同时段', async () => {
    const { service } = buildService();

    const result = await service.getAdminMemberSalesStats(
      { sub: 1 } as unknown as AuthenticatedUser,
      18,
    );

    // 本周 05-11(周一) ~ 05-15(今日)：05-14(400) + 05-15(500) = 900
    // 05-10(周日, 200) 不属于周一起算的本周
    expect(result.week.dataPoints.map((point) => point.label)).toEqual([
      '05/14',
      '05/15',
    ]);
    expect(result.week.totalSalesFen).toBe(900);
    expect(result.week.totalProfitFen).toBe(90);
    // 上周同时段 05-04(周一) ~ 05-08(周五) 12:00：仅 05-05 = 150 / 15
    // 环比 = (900-150)/150*100 = 500
    expect(result.week.salesGrowthPct).toBe(500);
    expect(result.week.profitGrowthPct).toBe(500);
  });

  it('本月取自然月，环比取上月同期（按天截断）', async () => {
    const { service } = buildService();

    const result = await service.getAdminMemberSalesStats(
      { sub: 1 } as unknown as AuthenticatedUser,
      18,
    );

    // 本月 05-01 ~ 05-15：300 + 150 + 100 + 200 + 400 + 500 = 1650
    expect(result.month.dataPoints.map((point) => point.label)).toEqual([
      '05/01',
      '05/05',
      '05/09',
      '05/10',
      '05/14',
      '05/15',
    ]);
    expect(result.month.totalSalesFen).toBe(1650);
    expect(result.month.totalProfitFen).toBe(165);
    // 上月同期 04-01 00:00 ~ 04-15 12:00：仅 04-05 = 600 / 60（04-20 不参与）
    // 环比 = (1650-600)/600*100 = 175
    expect(result.month.salesGrowthPct).toBe(175);
    expect(result.month.profitGrowthPct).toBe(175);
  });

  it('本年用月桶展示，环比取去年同期（完整月 + 截断月日桶），去年不含今年数据', async () => {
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
    // 去年同期 2025-01-01 ~ 2025-05-15 12:00：
    // 完整月（1 月桶 1900）+ 截断月（5 月日桶 250）= 2150 / 215
    // 环比 = (2100-2150)/2150*100 = -2.33
    expect(result.year.salesGrowthPct).toBe(-2.33);
    expect(result.year.profitGrowthPct).toBe(-2.33);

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

    // 第一次调用：查 store + 4 路分桶
    await service.getAdminMemberSalesStats(
      { sub: 1 } as unknown as AuthenticatedUser,
      18,
    );
    const firstQueryCount = prismaMock.$queryRaw.mock.calls.length;
    expect(firstQueryCount).toBe(4);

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
    expect(prismaMock.$queryRaw.mock.calls.length).toBe(firstQueryCount + 4);
  });
});
