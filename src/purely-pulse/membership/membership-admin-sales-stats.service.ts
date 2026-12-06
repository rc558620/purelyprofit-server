import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { AuthenticatedUser } from '../../purely-profit/auth/strategies/jwt.strategy';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import {
  formatShanghaiDayLabel,
  getShanghaiHour,
  getShanghaiMonth,
} from '../../shared/shanghai-time.utils';
import type {
  PulseAdminMemberSalesDataPointDto,
  PulseAdminMemberSalesPeriodSummaryDto,
  PulseAdminMemberSalesStatsDto,
} from './dto/pulse-membership-admin-sales-stats.response.dto';
import { PulseMembershipAccessService } from './membership-access.service';
import {
  buildMembershipStatsDateRanges,
  loadStoreSaleBuckets,
  type MembershipStatsDateRanges,
  type SaleBucketRow,
} from './membership-admin-stats.query';

/**
 * 营业详情统计 Redis 缓存 TTL（秒）。
 *
 * 与 club-stats 同口径：会员详情页弹窗反复打开时复用结果，
 * 写路径（订单录入 / 编辑）后最多延迟 15s 生效，可接受。
 *
 * 原先进程内 Map 缓存无法跨实例共享，多副本部署时每个副本各跑一遍 3 路分桶聚合。
 */
const SALES_STATS_CACHE_TTL_SECONDS = 15;

/**
 * 日桶覆盖的起始时间：取「上月 1 日」与「上周开始」的较早者。
 *
 * 原先用日桶覆盖「去年 1 月至今」（~365 天），但只有 year / lastYear 需要月粒度，
 * 已改由月桶覆盖。日桶只需覆盖本月日粒度展示 + 今日环比 + 上周 / 上月环比窗口。
 * `prevMonthStart` 通常比 `prevWeekStart` 更早，取 min 保证上周环比也完整覆盖。
 */
function resolveDailyBucketStart(ranges: MembershipStatsDateRanges): Date {
  const prevMonthMs = ranges.prevMonthStart.getTime();
  const prevWeekMs = ranges.prevWeekStart.getTime();
  return prevMonthMs <= prevWeekMs
    ? ranges.prevMonthStart
    : ranges.prevWeekStart;
}

/** 一段区间内的营业汇总（金额单位：分）。 */
interface SaleAmounts {
  salesFen: number;
  profitFen: number;
}

/** 数据点标签粒度：小时只用于「今日」，月用于「本年 / 去年」。 */
type SaleBucketLabel = 'hour' | 'day' | 'month';

const EMPTY_AMOUNTS: SaleAmounts = { salesFen: 0, profitFen: 0 };

/** 取区间 [start, end) 内的桶（桶起点为上海时区自然边界，半开区间即可精确切分）。 */
function sliceBuckets(
  rows: SaleBucketRow[],
  startMs: number,
  endMs: number,
): SaleBucketRow[] {
  return rows.filter((row) => {
    const bucketMs = row.bucket.getTime();
    return bucketMs >= startMs && bucketMs < endMs;
  });
}

function sumBuckets(
  rows: SaleBucketRow[],
  startMs: number,
  endMs: number,
): SaleAmounts {
  return sliceBuckets(rows, startMs, endMs).reduce<SaleAmounts>(
    (total, row) => ({
      salesFen: total.salesFen + row.salesFen,
      profitFen: total.profitFen + row.profitFen,
    }),
    { ...EMPTY_AMOUNTS },
  );
}

@Injectable()
export class PulseMembershipAdminSalesStatsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly accessService: PulseMembershipAccessService,
    private readonly redisService: RedisService,
  ) {}

  /**
   * 获取指定商家的营业详情统计（销售额 + 利润，5 个周期）。
   *
   * 查询次数：门店 1 + 月桶 1 + 日桶 1 + 小时桶 1 = 4。
   *
   * 性能优化：原先用一条日桶 SQL 覆盖「去年 1 月至今」（最多 ~365 天的逐日分桶），
   * 现在拆成三路并发：
   * - **月桶**（去年至今，≤24 行）：year / lastYear 的展示与环比直接用月桶；
   * - **日桶**（上月 1 日至今，≤60 行）：week / month 的日粒度展示 + 今日环比；
   * - **小时桶**（今日，≤24 行）：today 的小时粒度展示。
   *
   * SQL 侧扫描的 `sale_orders` 行数从「全年」降至「近两个月 + 今日」，
   * 三路并发后墙钟耗时与原来两条并发接近，但 DB 扫描量大幅减少。
   */
  async getAdminMemberSalesStats(
    user: AuthenticatedUser,
    memberId: number,
  ): Promise<PulseAdminMemberSalesStatsDto> {
    const store = await this.prisma.store.findUnique({
      where: { id: memberId },
      select: { id: true, owner: { select: { email: true } } },
    });
    if (!store) {
      throw new NotFoundException('会员不存在');
    }

    const canAccess = await this.accessService.canAccessAdminMember(
      user,
      memberId,
      { ownerEmail: store.owner.email },
    );
    if (!canAccess) {
      throw new ForbiddenException('暂无权限查看营业数据');
    }

    const storeId = memberId;

    // Redis TTL 缓存：同一门店的营业统计在 15s 内复用，
    // 避免用户反复打开会员详情弹窗时重跑 3 路分桶聚合。
    const redisKey = `pulse:membership:sales-stats:store:${storeId}`;
    const cached =
      await this.redisService.getJson<PulseAdminMemberSalesStatsDto>(redisKey);
    if (cached) {
      return cached;
    }

    const value = await this.loadSalesStats(storeId);
    await this.redisService.setJson(
      redisKey,
      value,
      SALES_STATS_CACHE_TTL_SECONDS,
    );
    return value;
  }

  /**
   * 营业详情统计取数：3 路并发分桶聚合。
   *
   * 查询次数：月桶 1 + 日桶 1 + 小时桶 1 = 3（门店 + 权限已在调用方完成）。
   */
  private async loadSalesStats(
    storeId: number,
  ): Promise<PulseAdminMemberSalesStatsDto> {
    const now = new Date();
    const ranges = buildMembershipStatsDateRanges(now);
    const todayEndMs = ranges.todayEnd.getTime();

    // 日桶只需覆盖「环比窗口 + 本月展示」，不再扫去年全年。
    const dailyStart = resolveDailyBucketStart(ranges);

    const [monthlyBuckets, dailyBuckets, hourlyBuckets] = await Promise.all([
      // 月桶：覆盖去年至今，供 year / lastYear 展示与环比
      loadStoreSaleBuckets(this.prisma, {
        storeId,
        granularity: 'month',
        start: ranges.lastYearStart,
        end: now,
      }),
      // 日桶：覆盖上月/上周 至 今，供 week / month 日粒度展示 + 今日环比
      loadStoreSaleBuckets(this.prisma, {
        storeId,
        granularity: 'day',
        start: dailyStart,
        end: now,
      }),
      // 小时桶：只覆盖今日
      loadStoreSaleBuckets(this.prisma, {
        storeId,
        granularity: 'hour',
        start: ranges.todayStart,
        end: now,
      }),
    ]);

    return {
      today: this.buildPeriod({
        period: 'today',
        rows: hourlyBuckets,
        granularity: 'hour',
        previous: sumBuckets(
          dailyBuckets,
          ranges.prevTodayStart.getTime(),
          ranges.todayStart.getTime(),
        ),
      }),
      week: this.buildPeriod({
        period: 'week',
        rows: sliceBuckets(
          dailyBuckets,
          ranges.weekStart.getTime(),
          todayEndMs,
        ),
        granularity: 'day',
        previous: sumBuckets(
          dailyBuckets,
          ranges.prevWeekStart.getTime(),
          ranges.weekStart.getTime(),
        ),
      }),
      month: this.buildPeriod({
        period: 'month',
        rows: sliceBuckets(
          dailyBuckets,
          ranges.monthStart.getTime(),
          todayEndMs,
        ),
        granularity: 'day',
        previous: sumBuckets(
          monthlyBuckets,
          ranges.prevMonthStart.getTime(),
          ranges.monthStart.getTime(),
        ),
      }),
      year: this.buildPeriod({
        period: 'year',
        rows: sliceBuckets(
          monthlyBuckets,
          ranges.yearStart.getTime(),
          todayEndMs,
        ),
        granularity: 'month',
        previous: sumBuckets(
          monthlyBuckets,
          ranges.prevYearStart.getTime(),
          ranges.prevYearEnd.getTime(),
        ),
      }),
      lastYear: this.buildPeriod({
        period: 'lastYear',
        rows: sliceBuckets(
          monthlyBuckets,
          ranges.lastYearStart.getTime(),
          ranges.lastYearEnd.getTime(),
        ),
        granularity: 'month',
        previous: null,
      }),
    };
  }

  /** 将分（整数）格式化为元展示字符串，去除尾随零。 */
  private static fenToDisplay(amountFen: number): string {
    return new Decimal(amountFen)
      .div(100)
      .toDecimalPlaces(2)
      .toString()
      .replace(/\.00$/, '')
      .replace(/(\.\d)0$/, '$1');
  }

  /** 由已取回的时间桶组装单个周期的汇总、环比与数据点。 */
  private buildPeriod(options: {
    period: string;
    rows: SaleBucketRow[];
    granularity: SaleBucketLabel;
    previous: SaleAmounts | null;
  }): PulseAdminMemberSalesPeriodSummaryDto {
    const { period, rows, granularity, previous } = options;

    let totalSalesFen = 0;
    let totalProfitFen = 0;
    const dataPoints: PulseAdminMemberSalesDataPointDto[] = [];

    for (const row of rows) {
      totalSalesFen += row.salesFen;
      totalProfitFen += row.profitFen;
      dataPoints.push({
        label: this.formatBucketLabel(row.bucket.getTime(), granularity),
        salesFen: row.salesFen,
        profitFen: row.profitFen,
        salesDisplay: PulseMembershipAdminSalesStatsService.fenToDisplay(
          row.salesFen,
        ),
        profitDisplay: PulseMembershipAdminSalesStatsService.fenToDisplay(
          row.profitFen,
        ),
      });
    }

    const prevSales = previous?.salesFen ?? 0;
    const prevProfit = previous?.profitFen ?? 0;

    return {
      period,
      totalSalesFen,
      totalProfitFen,
      totalSalesDisplay:
        PulseMembershipAdminSalesStatsService.fenToDisplay(totalSalesFen),
      totalProfitDisplay:
        PulseMembershipAdminSalesStatsService.fenToDisplay(totalProfitFen),
      salesGrowthPct:
        prevSales > 0
          ? Number((((totalSalesFen - prevSales) / prevSales) * 100).toFixed(2))
          : null,
      profitGrowthPct:
        prevProfit > 0
          ? Number(
              (((totalProfitFen - prevProfit) / prevProfit) * 100).toFixed(2),
            )
          : null,
      dataPoints,
    };
  }

  /** 根据粒度格式化时间桶标签（桶起点已是上海时区对齐的 UTC 瞬间）。 */
  private formatBucketLabel(
    bucketMs: number,
    granularity: SaleBucketLabel,
  ): string {
    if (granularity === 'hour') {
      return `${String(getShanghaiHour(bucketMs)).padStart(2, '0')}:00`;
    }
    if (granularity === 'day') {
      return formatShanghaiDayLabel(bucketMs);
    }
    return `${getShanghaiMonth(bucketMs) + 1}月`;
  }
}
