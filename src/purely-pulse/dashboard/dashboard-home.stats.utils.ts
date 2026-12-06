import { Money } from '../../shared/money.utils';
import {
  ONLINE_TREND_HOURS,
  UNKNOWN_REGION_LABEL,
} from './dashboard.constants';
import { calculatePercentChange } from './dashboard-math.utils';
import {
  normalizeRegionValues,
  toRevenueAmountDisplay,
} from './dashboard-revenue.utils';
import type { DashboardPartnerTopRow } from './dashboard.types';
import type {
  PulseHomeOnlineStats,
  PulseHomePromoSummary,
} from './dashboard-home.query';
import type {
  PulseDashboardOnlineStatsDto,
  PulseDashboardPartnerStatsDto,
  PulseDashboardPartnerTopItemDto,
} from './dto/pulse-dashboard-home.response.dto';

/**
 * 在线 / 活跃统计（真实数据，非模拟值）。
 *
 * 口径与下推前保持一致：
 * - `profitOnlineCount` / `clubOnlineCount`：最近 10 分钟内有鉴权请求、且归属
 *   对应产品线的账号数（库内按登录邮箱前缀判定，不再传输 email）
 * - `onlineCount`：两端之和
 * - `onlinePeak`：今日各小时「活跃人数」的最大值
 * - `onlineTrend`：最近 {@link ONLINE_TREND_HOURS} 小时活跃人数（sparkline）
 * - `onlineChangeRatio`：今日活跃人数较「昨日同一截断时刻」的百分比变化
 *
 * `counts` 与 `buckets` 已由 SQL 聚合完毕，这里只做数组组装与百分比计算。
 */
export function buildOnlineStats(
  input: PulseHomeOnlineStats,
): PulseDashboardOnlineStatsDto {
  const { counts, buckets } = input;
  const trendBuckets = new Array<number>(ONLINE_TREND_HOURS).fill(0);
  const todayBuckets = new Map<number, number>();

  for (const bucket of buckets) {
    if (bucket.trendBucket >= 0 && bucket.trendBucket < ONLINE_TREND_HOURS) {
      trendBuckets[bucket.trendBucket] += bucket.count;
    }
    // 今日峰值只统计上海自然日内的桶，昨日及更早的行桶号为负
    if (bucket.todayBucket >= 0) {
      todayBuckets.set(
        bucket.todayBucket,
        (todayBuckets.get(bucket.todayBucket) ?? 0) + bucket.count,
      );
    }
  }

  return {
    onlineCount: counts.onlineTotal,
    profitOnlineCount: counts.onlineTotal - counts.onlineClub,
    clubOnlineCount: counts.onlineClub,
    onlinePeak: Math.max(0, ...todayBuckets.values()),
    onlineChangeRatio:
      calculatePercentChange(counts.todayActive, counts.yesterdayActive, {
        fallback: 0,
      }) ?? 0,
    onlineTrend: trendBuckets,
  };
}

export interface BuildPartnerStatsParams {
  totalPartners: number;
  activePartnerCount: number;
  newThisMonthPartners: number;
  promoSummary: PulseHomePromoSummary;
}

export function buildPartnerStats(
  params: BuildPartnerStatsParams,
): PulseDashboardPartnerStatsDto {
  const { totalPartners, activePartnerCount, newThisMonthPartners } = params;
  const totalRevenueMoney = Money.fromDbCents(
    params.promoSummary.totalChargedCents,
  );
  const totalRevenueCents = totalRevenueMoney.toDbCents();
  // 人均按 Money 分摊到分，避免先转元后被 Math.round 抹掉精度
  const avgPerPartnerMoney =
    totalPartners > 0 ? totalRevenueMoney.divide(totalPartners) : Money.zero();
  const avgPerPartnerCents = avgPerPartnerMoney.toDbCents();

  return {
    total: totalPartners,
    newThisMonth: newThisMonthPartners,
    activeRate:
      totalPartners > 0
        ? Math.round((activePartnerCount / totalPartners) * 100)
        : 0,
    totalRevenue: totalRevenueCents,
    totalRevenueDisplay: toRevenueAmountDisplay(totalRevenueCents),
    totalOrders: params.promoSummary.totalOrders,
    avgPerPartner: avgPerPartnerCents,
    avgPerPartnerDisplay: toRevenueAmountDisplay(avgPerPartnerCents),
  };
}

export function buildPartnerTopList(
  rows: DashboardPartnerTopRow[],
): PulseDashboardPartnerTopItemDto[] {
  return rows.map((partner) => {
    const regionValues = normalizeRegionValues(partner.region);
    const revenueCents = Money.fromDbCents(partner.revenue).toDbCents();
    return {
      id: String(partner.id),
      name: partner.name,
      city: regionValues[1] ?? regionValues[0] ?? UNKNOWN_REGION_LABEL,
      orders: partner.orders,
      revenue: revenueCents,
      revenueDisplay: toRevenueAmountDisplay(revenueCents),
    };
  });
}
