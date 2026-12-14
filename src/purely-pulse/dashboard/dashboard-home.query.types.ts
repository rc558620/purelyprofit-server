import type { HomeRevenueRangePlan } from './dashboard-home.revenue.utils';
import type {
  DashboardPartnerTopRow,
  DashboardRevenueTypeCountRow,
} from './dashboard.types';

/** 首页在线 / 活跃统计的标量结果（库内 FILTER 聚合，避免把 DAU 行拉回 Node）。 */
export interface PulseHomeOnlineCounts {
  onlineTotal: number;
  onlineClub: number;
  todayActive: number;
  yesterdayActive: number;
}

/** 合并后的首页标量统计（原 4 个独立 count/aggregate 合并为一条 SQL）。 */
export interface PulseHomeScalarStats {
  totalPartners: number;
  activePartnerCount: number;
  pendingApplicationCount: number;
  newThisMonthPartners: number;
}

/** 合并后的首页营收汇总（原 previousRevenue + revenueTypeCounts 两条合并为一条 SQL）。 */
export interface PulseHomeRevenueAggregate {
  previousRevenueTotalCents: number;
  revenueTypeCounts: DashboardRevenueTypeCountRow[];
}

/**
 * 在线 / 活跃统计的小时桶。
 *
 * `todayBucket` 相对上海自然日 00:00，`trendBucket` 相对「now - 24h」滑动窗口；
 * 两者都由 SQL 直接算好，行数上限约 48 行（不再随活跃账号数线性增长）。
 */
export interface PulseHomeOnlineBucketRow {
  todayBucket: number;
  trendBucket: number;
  count: number;
}

export interface PulseHomeOnlineStats {
  counts: PulseHomeOnlineCounts;
  buckets: PulseHomeOnlineBucketRow[];
}

/** 首页营收趋势：SQL 侧按小时 / 自然日分桶后的结果（`bucketMs` 为分桶起点 UTC 毫秒）。 */
export interface PulseHomeRevenueTrendRow {
  bucketMs: number;
  amount: number;
}

/** 推广充值汇总：全平台累计单数与累计充值金额（分） */
export interface PulseHomePromoSummary {
  totalOrders: number;
  totalChargedCents: number;
}

/** 首页原始数据：一次并发查询拿齐所有卡片所需的底层数据 */
export interface PulseHomeRawData {
  totalPartners: number;
  activePartnerCount: number;
  pendingApplicationCount: number;
  newThisMonthPartners: number;
  revenueTrendRows: PulseHomeRevenueTrendRow[];
  previousRevenueTotalCents: number;
  partnerTopRows: DashboardPartnerTopRow[];
  promoSummary: PulseHomePromoSummary;
  revenueTypeCounts: DashboardRevenueTypeCountRow[];
  online: PulseHomeOnlineStats;
}

export interface LoadPulseHomeRawDataParams {
  region: string | undefined;
  regionCode: string | undefined;
  revenueRange: HomeRevenueRangePlan;
  now: Date;
}
