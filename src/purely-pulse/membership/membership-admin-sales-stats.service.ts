import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { AuthenticatedUser } from '../../purely-profit/auth/strategies/jwt.strategy';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import type {
  PulseAdminMemberSalesDataPointDto,
  PulseAdminMemberSalesPeriodSummaryDto,
  PulseAdminMemberSalesStatsDto,
} from './dto/pulse-membership-admin-sales-stats.response.dto';
import { PulseMembershipAccessService } from './membership-access.service';
import {
  buildMembershipStatsDateRanges,
  loadStoreSaleBuckets,
  type SaleBucketRow,
} from './membership-admin-stats.query';
import {
  buildSalesCompareWindows,
  fenToDisplay,
  formatSaleBucketLabel,
  resolveDailyBucketStart,
  sliceBuckets,
  sumBuckets,
  type SaleAmounts,
  type SaleBucketLabel,
} from './membership-admin-sales-stats.utils';

/**
 * 营业详情统计 Redis 缓存 TTL（秒）。
 *
 * 与 club-stats 同口径：会员详情页弹窗反复打开时复用结果，
 * 写路径（订单录入 / 编辑）后最多延迟 15s 生效，可接受。
 *
 * 原先进程内 Map 缓存无法跨实例共享，多副本部署时每个副本各跑一遍分桶聚合。
 */
const SALES_STATS_CACHE_TTL_SECONDS = 15;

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
   * 查询次数：门店 1 + 月桶 1 + 日桶 1 + 小时桶 1 + 去年同期日桶 ≤1。
   *
   * 分桶策略（并发执行）：
   * - **月桶**（去年至今，≤24 行）：year / lastYear 展示 + 年度同期完整月；
   * - **日桶**（上月 1 日至今，≤60 行）：week / month 展示 + 上周 / 上月同期对比；
   * - **小时桶**（昨日 + 今日，≤48 行）：today 展示 + 昨日同时段对比；
   * - **去年同期日桶**（≤31 行，仅覆盖去年同期被截断的最后一个自然月）：
   *   把年度同期对比按日截断到去年同一天，1 月 1 日 00:00 不发该查询。
   *
   * 所有周期环比均为「当期已过时长 vs 上一周期同期」等长窗口，
   * 与 Pulse 首页 / 营收明细口径一致。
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
    // 避免用户反复打开会员详情弹窗时重跑分桶聚合。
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
   * 营业详情统计取数：月桶 + 日桶 + 小时桶 + 去年同期截断月日桶。
   *
   * 查询次数：月桶 1 + 日桶 1 + 小时桶 1 + 去年同期日桶 ≤1 = 3~4
   * （门店 + 权限已在调用方完成）。去年同期日桶仅覆盖被当前时刻截断的最后
   * 一个自然月（≤31 天），当月清零（1 月 1 日 00:00）时不发该查询。
   */
  private async loadSalesStats(
    storeId: number,
  ): Promise<PulseAdminMemberSalesStatsDto> {
    const now = new Date();
    const ranges = buildMembershipStatsDateRanges(now);
    const todayEndMs = ranges.todayEnd.getTime();

    // 日桶只需覆盖「同期对比窗口 + 本月展示」，不再扫去年全年。
    const dailyStart = resolveDailyBucketStart(ranges);
    const compare = buildSalesCompareWindows(ranges, now.getTime());

    const [
      monthlyBuckets,
      dailyBuckets,
      hourlyBuckets,
      yearPartialDateBuckets,
    ] = await Promise.all([
      // 月桶：覆盖去年至今，供 year / lastYear 展示与年度同期完整月部分
      loadStoreSaleBuckets(this.prisma, {
        storeId,
        granularity: 'month',
        start: ranges.lastYearStart,
        end: now,
      }),
      // 日桶：覆盖上月/上周至今天，供 week / month 日粒度展示 + 同期对比
      loadStoreSaleBuckets(this.prisma, {
        storeId,
        granularity: 'day',
        start: dailyStart,
        end: now,
      }),
      // 小时桶：覆盖昨日 + 今日，供 today 展示 + 昨日同时段对比
      loadStoreSaleBuckets(this.prisma, {
        storeId,
        granularity: 'hour',
        start: ranges.prevTodayStart,
        end: now,
      }),
      // 去年同期最后一个月（≤31 天）：把年度同期按日截断到去年的同一天
      compare.yearPartialMonthStartMs < compare.year.endMs
        ? loadStoreSaleBuckets(this.prisma, {
            storeId,
            granularity: 'day',
            start: new Date(compare.yearPartialMonthStartMs),
            end: new Date(compare.year.endMs),
          })
        : Promise.resolve<SaleBucketRow[]>([]),
    ]);

    const prevYearMonthly = sumBuckets(
      monthlyBuckets,
      compare.year.startMs,
      compare.yearPartialMonthStartMs,
    );
    const prevYearPartial = sumBuckets(
      yearPartialDateBuckets,
      compare.yearPartialMonthStartMs,
      compare.year.endMs,
    );
    const prevYearTotals: SaleAmounts = {
      salesFen: prevYearMonthly.salesFen + prevYearPartial.salesFen,
      profitFen: prevYearMonthly.profitFen + prevYearPartial.profitFen,
    };

    return {
      today: this.buildPeriod({
        period: 'today',
        rows: sliceBuckets(
          hourlyBuckets,
          ranges.todayStart.getTime(),
          todayEndMs,
        ),
        granularity: 'hour',
        previous: sumBuckets(
          hourlyBuckets,
          compare.today.startMs,
          compare.today.endMs,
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
          compare.week.startMs,
          compare.week.endMs,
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
          dailyBuckets,
          compare.month.startMs,
          compare.month.endMs,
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
        previous: prevYearTotals,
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
        label: formatSaleBucketLabel(row.bucket.getTime(), granularity),
        salesFen: row.salesFen,
        profitFen: row.profitFen,
        salesDisplay: fenToDisplay(row.salesFen),
        profitDisplay: fenToDisplay(row.profitFen),
      });
    }

    const prevSales = previous?.salesFen ?? 0;
    const prevProfit = previous?.profitFen ?? 0;

    return {
      period,
      totalSalesFen,
      totalProfitFen,
      totalSalesDisplay: fenToDisplay(totalSalesFen),
      totalProfitDisplay: fenToDisplay(totalProfitFen),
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
}
