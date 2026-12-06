import { Injectable, Logger } from '@nestjs/common';
import type { AuthenticatedUser } from '../../purely-profit/auth/strategies/jwt.strategy';
import { PrismaService } from '../../prisma/prisma.service';
import { Money } from '../../shared/money.utils';
import { buildCacheRefreshTaskKey } from '../../redis/keys';
import {
  buildPulseDashboardRevenueDetailCacheKey,
  buildPulseDashboardRevenueDetailVersionKey,
} from '../pulse.cache-keys';
import { RefreshableCacheService } from '../../redis/refreshable-cache.service';
import { RedisService } from '../../redis/redis.service';
import {
  DEFAULT_REVENUE_DETAIL_PERIOD,
  EMPTY_REGION_PLACEHOLDER,
  PULSE_REVENUE_DETAIL_DEFAULT_PAGE_SIZE,
  PULSE_REVENUE_DETAIL_MAX_PAGE_SIZE,
  REVENUE_DETAIL_RANGE_PERIOD,
  REVENUE_DETAIL_SINGLE_DAY_PERIOD,
} from './dashboard.constants';
import { calculatePercentChange } from './dashboard-math.utils';
import {
  buildRevenueTrendFromBuckets,
  buildRevenueTypeDistributionFromLabelCounts,
  calcRevenuePeakFromBuckets,
  formatHourMinute,
  mapRevenuePlanLabel,
  toRevenueAmountDisplay,
} from './dashboard-revenue.utils';
import {
  loadRevenueDetailRecordPage,
  loadRevenueDetailRegionMap,
  loadRevenueDetailTotals,
  loadRevenueDetailTrendBuckets,
  loadRevenueDetailTypeCounts,
  resolveRevenueDetailStoreIds,
} from './dashboard-revenue-detail.query';
import {
  buildDateRange,
  buildHomeRevenueRange,
  buildPreviousSequentialRange,
  buildSingleDayRange,
  DAY_MS,
  getInclusiveDayCount,
  type TimeRange,
} from './dashboard-time.utils';
import type {
  GetPulseRevenueDetailQueryDto,
  PulseHomeRevenuePeriodValue,
} from './dto/pulse-dashboard-query.dto';
import type { PulseRevenueDetailResponseDto } from './dto/pulse-dashboard-revenue-detail.response.dto';

const PULSE_DASHBOARD_REVENUE_DETAIL_CACHE_TTL_SECONDS = 20;
const PULSE_DASHBOARD_REVENUE_DETAIL_REFRESH_AFTER_MS = 8_000;

/** 汇总部分（趋势 / 指标 / 类型分布），与分页无关，独立缓存。 */
type RevenueDetailSummary = Pick<
  PulseRevenueDetailResponseDto,
  'revenueTrend' | 'revenueSummary' | 'revenueTypeBreakdown' | 'totalRecords'
>;

@Injectable()
export class PulseDashboardRevenueDetailService {
  private readonly logger = new Logger(PulseDashboardRevenueDetailService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly refreshableCache: RefreshableCacheService,
    private readonly redisService: RedisService,
  ) {}

  async getRevenueDetail(
    _user: AuthenticatedUser,
    queryDto: GetPulseRevenueDetailQueryDto,
  ): Promise<PulseRevenueDetailResponseDto> {
    const page = Math.max(1, queryDto.page ?? 1);
    const pageSize = Math.min(
      Math.max(1, queryDto.pageSize ?? PULSE_REVENUE_DETAIL_DEFAULT_PAGE_SIZE),
      PULSE_REVENUE_DETAIL_MAX_PAGE_SIZE,
    );
    const now = new Date();
    const regionFilters = this.extractRevenueRegionFilters(queryDto);
    // 库内解析只返回命中的 storeId，不再把全量门店 JSON 拉回内存过滤。
    const storeIds = await resolveRevenueDetailStoreIds(
      this.prisma,
      this.redisService,
      regionFilters,
    );

    if (storeIds !== null && storeIds.length === 0) {
      return this.buildEmptyResponse(queryDto, now, page, pageSize);
    }

    const cacheKey = buildPulseDashboardRevenueDetailCacheKey({
      period: queryDto.period,
      date: queryDto.date,
      startDate: queryDto.startDate,
      endDate: queryDto.endDate,
      regionValues: queryDto.regionValues,
      regionCode: queryDto.regionCode,
      provinceCode: queryDto.provinceCode,
      cityCode: queryDto.cityCode,
      districtCode: queryDto.districtCode,
    });

    const summary =
      await this.refreshableCache.getOrLoadRefreshableJson<RevenueDetailSummary>(
        {
          cacheKey,
          taskKey: buildCacheRefreshTaskKey(cacheKey),
          versionKey: buildPulseDashboardRevenueDetailVersionKey(),
          ttlSeconds: PULSE_DASHBOARD_REVENUE_DETAIL_CACHE_TTL_SECONDS,
          refreshAfterMs: PULSE_DASHBOARD_REVENUE_DETAIL_REFRESH_AFTER_MS,
          loadValue: () => this.buildSummary(queryDto, storeIds),
        },
      );

    const records = await this.buildRecords(queryDto, storeIds, page, pageSize);

    return {
      ...summary,
      records,
      page,
      pageSize,
      hasMore: page * pageSize < summary.totalRecords,
      generatedAt: now.getTime(),
    };
  }

  /** 汇总：两条 aggregate + 趋势分桶 + 类型 groupBy，不拉记录行。 */
  private async buildSummary(
    queryDto: GetPulseRevenueDetailQueryDto,
    storeIds: number[] | null,
  ): Promise<RevenueDetailSummary> {
    const { currentRange, previousRange, displayPeriod } =
      this.resolveRevenueDetailRanges(queryDto, new Date());
    const trendGranularity = displayPeriod === 'today' ? 'hour' : 'day';
    const [totals, trendBuckets, typeCounts] = await Promise.all([
      loadRevenueDetailTotals(
        this.prisma,
        currentRange,
        previousRange,
        storeIds,
      ),
      loadRevenueDetailTrendBuckets(
        this.prisma,
        currentRange,
        storeIds,
        trendGranularity,
      ),
      loadRevenueDetailTypeCounts(this.prisma, currentRange, storeIds),
    ]);

    const avgTotal = Money.fromDbCents(totals.currentTotal)
      .divide(getInclusiveDayCount(currentRange))
      .toDbCents();
    const peakTotal = calcRevenuePeakFromBuckets(trendBuckets);
    const typeRows: Array<{ typeLabel: string; count: number }> =
      typeCounts.map((row) => ({
        typeLabel: mapRevenuePlanLabel(row.planId, row.planName),
        count: row.count,
      }));

    return {
      revenueTrend: buildRevenueTrendFromBuckets(trendBuckets, displayPeriod),
      revenueSummary: {
        total: totals.currentTotal,
        totalDisplay: toRevenueAmountDisplay(totals.currentTotal),
        avg: avgTotal,
        avgDisplay: toRevenueAmountDisplay(avgTotal),
        growth:
          calculatePercentChange(totals.currentTotal, totals.previousTotal, {
            fallback: 0,
          }) ?? 0,
        orders: totals.currentCount,
        peak: peakTotal,
        peakDisplay: toRevenueAmountDisplay(peakTotal),
      },
      revenueTypeBreakdown:
        buildRevenueTypeDistributionFromLabelCounts(typeRows),
      totalRecords: totals.currentCount,
    };
  }

  /** 记录：只对当前页做带门店 / owner 关联的查询。 */
  private async buildRecords(
    queryDto: GetPulseRevenueDetailQueryDto,
    storeIds: number[] | null,
    page: number,
    pageSize: number,
  ): Promise<PulseRevenueDetailResponseDto['records']> {
    const { currentRange } = this.resolveRevenueDetailRanges(
      queryDto,
      new Date(),
    );
    const orders = await loadRevenueDetailRecordPage(
      this.prisma,
      currentRange,
      storeIds,
      page,
      pageSize,
    );
    const pageStoreIds = Array.from(
      new Set(orders.map((order) => order.storeId)),
    );
    // 只为当前页门店补齐地区映射：命中页通常远小于全量门店。
    const regionMap = await loadRevenueDetailRegionMap(
      this.prisma,
      pageStoreIds,
    );

    return orders.map((order) => ({
      id: String(order.id),
      user:
        order.store.owner.realName?.trim() ||
        order.store.owner.name?.trim() ||
        order.store.name,
      type: mapRevenuePlanLabel(order.planId, order.planName),
      amount: order.amount,
      amountDisplay: toRevenueAmountDisplay(order.amount),
      region: this.buildRevenueRegionText(
        regionMap.get(order.storeId) ?? [],
        order.store.address,
      ),
      time: formatHourMinute(order.createdAt),
    }));
  }

  private buildEmptyResponse(
    queryDto: GetPulseRevenueDetailQueryDto,
    now: Date,
    page: number,
    pageSize: number,
  ): PulseRevenueDetailResponseDto {
    const { displayPeriod } = this.resolveRevenueDetailRanges(queryDto, now);
    return {
      revenueTrend: buildRevenueTrendFromBuckets([], displayPeriod),
      revenueSummary: {
        total: 0,
        totalDisplay: toRevenueAmountDisplay(0),
        avg: 0,
        avgDisplay: toRevenueAmountDisplay(0),
        growth: 0,
        orders: 0,
        peak: 0,
        peakDisplay: toRevenueAmountDisplay(0),
      },
      revenueTypeBreakdown: buildRevenueTypeDistributionFromLabelCounts([]),
      records: [],
      totalRecords: 0,
      page,
      pageSize,
      hasMore: false,
      generatedAt: now.getTime(),
    };
  }

  private resolveRevenueDetailRanges(
    queryDto: GetPulseRevenueDetailQueryDto,
    now: Date,
  ): {
    currentRange: TimeRange;
    previousRange: TimeRange;
    displayPeriod: PulseHomeRevenuePeriodValue;
  } {
    if (queryDto.date) {
      const currentRange = buildSingleDayRange(queryDto.date);
      return {
        currentRange,
        previousRange: {
          start: currentRange.start - DAY_MS,
          end: currentRange.end - DAY_MS,
        },
        displayPeriod: REVENUE_DETAIL_SINGLE_DAY_PERIOD,
      };
    }

    if (queryDto.startDate && queryDto.endDate) {
      const currentRange = buildDateRange(queryDto.startDate, queryDto.endDate);
      return {
        currentRange,
        previousRange: buildPreviousSequentialRange(currentRange),
        displayPeriod: REVENUE_DETAIL_RANGE_PERIOD,
      };
    }

    const displayPeriod = queryDto.period ?? DEFAULT_REVENUE_DETAIL_PERIOD;
    const currentRange = buildHomeRevenueRange(displayPeriod, now);
    return {
      currentRange,
      previousRange: buildPreviousSequentialRange(currentRange, displayPeriod),
      displayPeriod,
    };
  }

  private extractRevenueRegionFilters(
    queryDto: GetPulseRevenueDetailQueryDto,
  ): string[] {
    const filters = [
      queryDto.districtCode,
      queryDto.cityCode,
      queryDto.provinceCode,
      queryDto.regionCode,
      ...(queryDto.regionValues?.split(',') ?? []),
    ]
      .map((item) => item?.trim() ?? '')
      .filter(Boolean);

    return Array.from(new Set(filters));
  }

  private buildRevenueRegionText(
    regionCodes: string[],
    address: string | null,
  ): string {
    if (regionCodes.length > 0) {
      return regionCodes.join(' · ');
    }

    return address?.trim() || EMPTY_REGION_PLACEHOLDER;
  }
}
