import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { BusinessAnalysisService } from '../../purely-profit/dashboard/business-analysis/business-analysis.service';
import type { GetBusinessAnalysisQueryDto } from '../../purely-profit/dashboard/business-analysis/dto/business-analysis-query.dto';
import type { BusinessAnalysisResponseDto } from '../../purely-profit/dashboard/business-analysis/dto/business-analysis-response.dto';
import { PrismaService } from '../../prisma/prisma.service';
import { buildCacheRefreshTaskKey } from '../../redis/keys';
import {
  buildPulseDashboardOverviewCacheKey,
  buildPulseDashboardOverviewVersionKey,
  buildPulseDashboardStoresCacheKey,
} from '../pulse.cache-keys';
import { RefreshableCacheService } from '../../redis/refreshable-cache.service';
import type { AuthenticatedUser } from '../../purely-profit/auth/strategies/jwt.strategy';
import { PulseStoreContextService } from '../pulse-store-context.service';
import type { PulseTargetStoreSummary } from '../pulse-store-context.types';
import { DashboardAggregatorService } from './dashboard-aggregator.service';
import {
  DEFAULT_DASHBOARD_ANALYSIS_PERIOD,
  DEFAULT_DASHBOARD_OVERVIEW_PERIOD,
  DEFAULT_DASHBOARD_STORES_PERIOD,
  PERIOD_ORDER_LABEL,
  PERIOD_PROFIT_LABEL,
} from './dashboard.constants';
import type {
  DashboardOverviewCompareStats,
  DashboardOverviewCurrentStats,
  DashboardStoreRankContext,
} from './dashboard.types';
import {
  calculatePercentChange,
  calculateRatioPercent,
  subtractMoney,
} from './dashboard-math.utils';
import { buildDashboardSalesTrendFromBuckets } from './dashboard-trend.utils';
import {
  buildCompareRange,
  buildCurrentRange,
  type TimeRange,
} from './dashboard-time.utils';
import type {
  GetPulseDashboardAnalysisQueryDto,
  GetPulseDashboardOverviewQueryDto,
  GetPulseDashboardStoresQueryDto,
  PulseDashboardPeriodValue,
} from './dto/pulse-dashboard-query.dto';
import type {
  PulseDashboardMetaDto,
  PulseDashboardOverviewResponseDto,
  PulseDashboardSalesTrendDto,
  PulseDashboardStatsDto,
  PulseDashboardStoreRankItemDto,
  PulseDashboardStoresResponseDto,
} from './dto/pulse-dashboard-overview.response.dto';

/**
 * `date_trunc` 粒度白名单常量。
 *
 * `date_trunc` 的第一个参数不能参数化绑定（PostgreSQL 要求它为 text literal），
 * 原先用 `Prisma.raw(`'${granularity}'`)` 拼接虽然安全，但三种粒度各自生成不同 SQL 文本，
 * 无法复用 prepared statement plan cache。
 *
 * 改为常量后，同一种粒度只产生一种 SQL 文本，plan cache 命中率提升。
 * 值固定为 'hour' | 'day' | 'month'，且不来自用户输入，无注入风险。
 */
const DATE_TRUNC_HOUR = 'hour' as const;
const DATE_TRUNC_DAY = 'day' as const;
const DATE_TRUNC_MONTH = 'month' as const;

const PULSE_DASHBOARD_OVERVIEW_CACHE_TTL_SECONDS = 20;
const PULSE_DASHBOARD_OVERVIEW_REFRESH_AFTER_MS = 10_000;

@Injectable()
export class PulseDashboardOverviewService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly refreshableCache: RefreshableCacheService,
    private readonly dashboardAggregatorService: DashboardAggregatorService,
    private readonly businessAnalysisService: BusinessAnalysisService,
    private readonly pulseStoreContextService: PulseStoreContextService,
  ) {}

  async getOverview(
    user: AuthenticatedUser,
    queryDto: GetPulseDashboardOverviewQueryDto,
  ): Promise<PulseDashboardOverviewResponseDto> {
    const period = queryDto.period ?? DEFAULT_DASHBOARD_OVERVIEW_PERIOD;
    const targetStore = await this.resolveDashboardTargetStore(
      user,
      queryDto.storeId,
      '当前未选中目标门店，暂无法查看经营总览',
    );
    const cacheKey = buildPulseDashboardOverviewCacheKey(
      targetStore.id,
      period,
    );

    return this.refreshableCache.getOrLoadRefreshableJson({
      cacheKey,
      taskKey: buildCacheRefreshTaskKey(cacheKey),
      // 门店维度版本号：写路径只 INCR，读路径多一次 GET
      versionKey: buildPulseDashboardOverviewVersionKey(targetStore.id),
      ttlSeconds: PULSE_DASHBOARD_OVERVIEW_CACHE_TTL_SECONDS,
      refreshAfterMs: PULSE_DASHBOARD_OVERVIEW_REFRESH_AFTER_MS,
      loadValue: () => this.buildOverview(targetStore, period),
    });
  }

  async getStores(
    user: AuthenticatedUser,
    queryDto: GetPulseDashboardStoresQueryDto,
  ): Promise<PulseDashboardStoresResponseDto> {
    const period = queryDto.period ?? DEFAULT_DASHBOARD_STORES_PERIOD;
    const targetStore = await this.resolveDashboardTargetStore(
      user,
      queryDto.storeId,
      '当前未选中目标门店，暂无法查看门店排行',
    );
    const cacheKey = buildPulseDashboardStoresCacheKey(targetStore.id, period);

    return this.refreshableCache.getOrLoadRefreshableJson({
      cacheKey,
      taskKey: buildCacheRefreshTaskKey(cacheKey),
      versionKey: buildPulseDashboardOverviewVersionKey(targetStore.id),
      ttlSeconds: PULSE_DASHBOARD_OVERVIEW_CACHE_TTL_SECONDS,
      refreshAfterMs: PULSE_DASHBOARD_OVERVIEW_REFRESH_AFTER_MS,
      loadValue: () => this.buildStores(targetStore, period),
    });
  }

  private async buildStores(
    targetStore: PulseTargetStoreSummary,
    period: PulseDashboardPeriodValue,
  ): Promise<PulseDashboardStoresResponseDto> {
    const storeIds = [targetStore.id];
    const nowMs = Date.now();
    const currentRange = buildCurrentRange(period, nowMs);

    // 门店基础信息与两项汇总互不依赖，合并进同一个 Promise.all：
    // 单用户场景下述瓶颈是单请求往返次数，而不是并发吞吐。
    const [storeRows, salesTotals, costTotals] = await Promise.all([
      this.prisma.store.findMany({
        where: { id: { in: storeIds }, deletedAt: null },
        select: { id: true, name: true, address: true },
      }),
      this.dashboardAggregatorService.aggregateSalesByStore(
        storeIds,
        currentRange,
      ),
      this.dashboardAggregatorService.aggregateCostsByStore(
        storeIds,
        currentRange,
      ),
    ]);

    const storeRankContexts: DashboardStoreRankContext[] = storeRows.map(
      (store) => ({
        store,
        sales: salesTotals[store.id] ?? {
          totalRevenue: 0,
          totalProfit: 0,
          orderCount: 0,
        },
        totalCost: costTotals[store.id] ?? 0,
      }),
    );

    const stores: PulseDashboardStoreRankItemDto[] = storeRankContexts.map(
      ({ store, sales, totalCost }) => {
        const profit = subtractMoney(sales.totalRevenue, totalCost);
        const profitRate = calculateRatioPercent(profit, sales.totalRevenue, 2);

        return {
          storeId: store.id,
          storeName: store.name,
          address: store.address,
          profit,
          revenue: sales.totalRevenue,
          totalCost,
          orderCount: sales.orderCount,
          profitRate,
          rank: 0,
        };
      },
    );

    stores.sort((left, right) => right.profit - left.profit);
    stores.forEach((item, index) => {
      item.rank = index + 1;
    });

    return {
      meta: this.buildMeta(
        period,
        targetStore.id,
        storeIds.length,
        currentRange,
      ),
      stores,
    };
  }

  async getAnalysis(
    user: AuthenticatedUser,
    queryDto: GetPulseDashboardAnalysisQueryDto,
  ): Promise<BusinessAnalysisResponseDto> {
    const targetStore = await this.resolveDashboardTargetStore(
      user,
      queryDto.storeId,
      '当前未选中目标门店，暂无法查看经营分析',
    );

    const analysisPeriod: GetBusinessAnalysisQueryDto['period'] =
      queryDto.period ?? DEFAULT_DASHBOARD_ANALYSIS_PERIOD;
    const proxyQuery: GetBusinessAnalysisQueryDto = {
      period: analysisPeriod,
      storeId: targetStore.id,
      startTime: queryDto.startTime,
      endTime: queryDto.endTime,
    };

    // 与 profit 端经营分析保持一致的会员历史窗口语义：子账号不受历史窗口裁剪。
    // 早期实现不传该标识，恒按老板口径裁剪，子账号调用方会拿到被裁剪的数据。
    const callerIsSubAccount =
      user.currentMembership?.subjectType === 'sub_account';

    return this.businessAnalysisService.getAnalysisByStoreId(
      targetStore.id,
      proxyQuery,
      callerIsSubAccount,
    );
  }

  private async buildOverview(
    targetStore: PulseTargetStoreSummary,
    period: PulseDashboardPeriodValue,
  ): Promise<PulseDashboardOverviewResponseDto> {
    const storeIds = [targetStore.id];
    const nowMs = Date.now();
    const currentRange = buildCurrentRange(period, nowMs);
    const compareRange = buildCompareRange(period, currentRange);

    // 合并 current / compare 查询：原 5 路（2 × aggregateSales + 2 × aggregateCosts +
    // 1 × salesTrend）合并为 3 路（aggregateSalesWithCompare + aggregateCostsWithCompare
    // + salesTrend），减少两次 DB 往返并各少一遍全条件扫描。
    const [salesAgg, costsAgg, salesTrend] = await Promise.all([
      this.dashboardAggregatorService.aggregateSalesWithCompare(
        storeIds,
        currentRange,
        compareRange,
      ),
      this.dashboardAggregatorService.aggregateCostsWithCompare(
        storeIds,
        currentRange,
        compareRange,
      ),
      this.buildSalesTrend(storeIds, period, currentRange),
    ]);

    const currentAgg = salesAgg.current;
    const compareAgg = salesAgg.compare;
    const costSum = costsAgg.current;
    const compareCostSum = costsAgg.compare;

    const currentProfit = subtractMoney(currentAgg.totalRevenue, costSum);
    const compareProfit = subtractMoney(
      compareAgg.totalRevenue,
      compareCostSum,
    );

    return {
      stats: this.buildStats(
        period,
        currentAgg,
        compareAgg,
        currentProfit,
        compareProfit,
        costSum,
      ),
      salesTrend,
      meta: this.buildMeta(
        period,
        targetStore.id,
        storeIds.length,
        currentRange,
      ),
    };
  }

  private async resolveDashboardTargetStore(
    user: AuthenticatedUser,
    requestedStoreId: number | undefined,
    notFoundMessage: string,
  ): Promise<PulseTargetStoreSummary> {
    return this.pulseStoreContextService.resolveTargetStoreOrThrow(user, {
      requestedStoreId,
      persistResolvedSelection: true,
      notFoundMessage,
    });
  }

  /**
   * 趋势数据：SQL 侧按粒度分桶聚合后只返回 ≤ 366 行，不再把全量订单行拉回 Node。
   *
   * - today: 按上海时区小时分桶
   * - week / month: 按上海时区天分桶
   * - year: 按上海时区月分桶
   *
   * `date` 列是 `timestamp without time zone`（存 UTC 墙钟），
   * 先按 UTC 解释再转上海时区截断，最后还原成 UTC 毫秒返回。
   */
  private async buildSalesTrend(
    storeIds: number[],
    period: PulseDashboardPeriodValue,
    currentRange: TimeRange,
  ): Promise<PulseDashboardSalesTrendDto> {
    const granularity =
      period === 'today'
        ? DATE_TRUNC_HOUR
        : period === 'year'
          ? DATE_TRUNC_MONTH
          : DATE_TRUNC_DAY;

    const rows = await this.prisma.$queryRaw<
      Array<{ bucketMs: number; totalRevenue: number }>
    >`SELECT
        (extract(epoch from (
          date_trunc(${Prisma.raw(`'${granularity}'`)},
            (so.date AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Shanghai'
          ) AT TIME ZONE 'Asia/Shanghai'
        )) * 1000)::double precision AS "bucketMs",
        COALESCE(SUM(so.total_revenue), 0)::double precision AS "totalRevenue"
      FROM sale_orders so
      WHERE so.store_id IN (${Prisma.join(storeIds)})
        AND so.date >= ${new Date(currentRange.start)}
        AND so.date <= ${new Date(currentRange.end)}
      GROUP BY 1
      ORDER BY 1`;

    return buildDashboardSalesTrendFromBuckets(rows, period);
  }

  private buildStats(
    period: PulseDashboardPeriodValue,
    current: DashboardOverviewCurrentStats,
    compare: DashboardOverviewCompareStats,
    currentProfit: number,
    compareProfit: number,
    currentCost: number,
  ): PulseDashboardStatsDto {
    return {
      profitLabel: PERIOD_PROFIT_LABEL[period],
      profit: currentProfit,
      profitChange:
        calculatePercentChange(currentProfit, compareProfit, {
          absoluteBase: true,
        }) ?? null,
      orderLabel: PERIOD_ORDER_LABEL[period],
      orderCount: current.orderCount,
      orderChange:
        calculatePercentChange(current.orderCount, compare.orderCount) ?? null,
      revenue: current.totalRevenue,
      totalCost: currentCost,
    };
  }

  private buildMeta(
    period: PulseDashboardPeriodValue,
    storeId: number | null,
    storeCount: number,
    currentRange: TimeRange,
  ): PulseDashboardMetaDto {
    return {
      period,
      storeId,
      storeCount,
      startAt: currentRange.start,
      endAt: currentRange.end,
      generatedAt: Date.now(),
    };
  }
}
