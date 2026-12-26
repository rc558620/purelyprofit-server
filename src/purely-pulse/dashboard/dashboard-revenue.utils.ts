import {
  REVENUE_FALLBACK_LABEL,
  REVENUE_LIFETIME_LABEL,
  REVENUE_MONTHLY_LABEL,
  REVENUE_QUARTERLY_LABEL,
  REVENUE_TYPE_LABELS,
  REVENUE_YEARLY_LABEL,
} from './dashboard.constants';
import type {
  DashboardRevenueOrderRow,
  DashboardRevenueTypeCountRow,
  DashboardRevenueTypeLabelRow,
} from './dashboard.types';
import type { RevenueTrendBucketRow } from './dashboard-revenue-detail.query';
import type { PulseHomeRevenuePeriodValue } from './dto/pulse-dashboard-query.dto';
import { formatDateLabel } from './dashboard-time.utils';
import {
  formatShanghaiTime,
  getShanghaiHour,
} from '../../shared/shanghai-time.utils';
import { Money } from '../../shared/money.utils';

/**
 * 分（整数）→ 元展示字符串。
 * 金额展示值统一由后端计算，前端只做纯展示，不参与任何换算。
 */
export function toRevenueAmountDisplay(amountFen: number): string {
  return Money.fromDbCents(amountFen)
    .toFixedOutputYuan()
    .replace(/\.00$/, '')
    .replace(/(\.\d)0$/, '$1');
}

export function mapRevenuePlanLabel(
  planId: string,
  planName?: string | null,
): string {
  if (planId === 'monthly') {
    return REVENUE_MONTHLY_LABEL;
  }
  if (planId === 'quarterly') {
    return REVENUE_QUARTERLY_LABEL;
  }
  if (planId === 'yearly' || planId === 'annual') {
    return REVENUE_YEARLY_LABEL;
  }
  if (planId === 'lifetime' || planId === 'ages' || planId === 'permanent') {
    return REVENUE_LIFETIME_LABEL;
  }
  if (planName?.includes('月')) {
    return REVENUE_MONTHLY_LABEL;
  }
  if (planName?.includes('季')) {
    return REVENUE_QUARTERLY_LABEL;
  }
  if (planName?.includes('年')) {
    return REVENUE_YEARLY_LABEL;
  }
  if (
    planName?.includes('永久') ||
    planName?.includes('终身') ||
    planName?.toUpperCase().includes('AGES')
  ) {
    return REVENUE_LIFETIME_LABEL;
  }

  return REVENUE_FALLBACK_LABEL;
}

export function buildRevenueTypeDistribution(
  rows: DashboardRevenueTypeLabelRow[],
): Array<{ label: string; value: number }> {
  if (rows.length === 0) {
    return REVENUE_TYPE_LABELS.map((label) => ({ label, value: 0 }));
  }

  const countMap = new Map<string, number>();
  for (const row of rows) {
    countMap.set(row.typeLabel, (countMap.get(row.typeLabel) ?? 0) + 1);
  }

  return mapRevenueTypeDistributionByCountMap(countMap, rows.length);
}

export function buildRevenueTypeDistributionFromPlanCounts(
  rows: DashboardRevenueTypeCountRow[],
): Array<{ label: string; value: number }> {
  if (rows.length === 0) {
    return REVENUE_TYPE_LABELS.map((label) => ({ label, value: 0 }));
  }

  const countMap = new Map<string, number>();
  let totalCount = 0;

  for (const row of rows) {
    const typeLabel = mapRevenuePlanLabel(row.planId);
    countMap.set(typeLabel, (countMap.get(typeLabel) ?? 0) + row.count);
    totalCount += row.count;
  }

  return mapRevenueTypeDistributionByCountMap(countMap, totalCount);
}

export function buildRevenueTypeDistributionFromLabelCounts(
  rows: Array<{ typeLabel: string; count: number }>,
): Array<{ label: string; value: number }> {
  if (rows.length === 0) {
    return REVENUE_TYPE_LABELS.map((label) => ({ label, value: 0 }));
  }

  const countMap = new Map<string, number>();
  let totalCount = 0;
  for (const row of rows) {
    countMap.set(row.typeLabel, (countMap.get(row.typeLabel) ?? 0) + row.count);
    totalCount += row.count;
  }

  return mapRevenueTypeDistributionByCountMap(countMap, totalCount);
}

export function buildRevenueTrend(
  orders: DashboardRevenueOrderRow[],
  displayPeriod: PulseHomeRevenuePeriodValue,
  amountMapper: (amount: number) => number = (amount) => amount,
): { dates: string[]; values: number[]; valuesDisplay: string[] } {
  // 使用 label → { total, firstDate } 的聚合结构，
  // firstDate 保留原始 Date 用于排序，避免跨年时纯字符串比较错误
  const bucketMap = new Map<string, { total: number; firstDate: Date }>();

  for (const order of orders) {
    const key =
      displayPeriod === 'today'
        ? `${String(getShanghaiHour(order.createdAt.getTime())).padStart(2, '0')}:00`
        : formatDateLabel(order.createdAt);
    const existing = bucketMap.get(key);
    if (existing) {
      existing.total += order.amount;
    } else {
      bucketMap.set(key, { total: order.amount, firstDate: order.createdAt });
    }
  }

  const sortedEntries = Array.from(bucketMap.entries()).sort(
    (left, right) => left[1].firstDate.getTime() - right[1].firstDate.getTime(),
  );

  return {
    dates: sortedEntries.map(([date]) => date),
    values: sortedEntries.map(([, { total }]) => amountMapper(total)),
    valuesDisplay: sortedEntries.map(([, { total }]) =>
      toRevenueAmountDisplay(total),
    ),
  };
}

/**
 * 从 SQL 分桶结果构建趋势 DTO。
 *
 * 与 {@link buildRevenueTrend} 的区别：输入已经是库侧聚合好的桶，
 * 不再需要在 Node 里逐行归桶。桶粒度由调用方在 SQL 侧决定。
 */
export function buildRevenueTrendFromBuckets(
  buckets: RevenueTrendBucketRow[],
  displayPeriod: PulseHomeRevenuePeriodValue,
  amountMapper: (amount: number) => number = (amount) => amount,
): { dates: string[]; values: number[]; valuesDisplay: string[] } {
  const sorted = [...buckets].sort(
    (left, right) => left.bucketMs - right.bucketMs,
  );

  const dates: string[] = [];
  const values: number[] = [];
  const valuesDisplay: string[] = [];

  for (const bucket of sorted) {
    const date = new Date(bucket.bucketMs);
    const label =
      displayPeriod === 'today'
        ? `${String(getShanghaiHour(date.getTime())).padStart(2, '0')}:00`
        : formatDateLabel(date);
    dates.push(label);
    values.push(amountMapper(bucket.amount));
    valuesDisplay.push(toRevenueAmountDisplay(bucket.amount));
  }

  return { dates, values, valuesDisplay };
}

export function calcRevenuePeakAmount(
  orders: DashboardRevenueOrderRow[],
  amountMapper: (amount: number) => number = (amount) => amount,
): number {
  const dailyTotals = new Map<string, number>();
  for (const order of orders) {
    const key = formatDateLabel(order.createdAt);
    dailyTotals.set(key, (dailyTotals.get(key) ?? 0) + order.amount);
  }

  return amountMapper(Math.max(0, ...dailyTotals.values()));
}

/**
 * 从按天分桶的结果计算峰值金额。
 *
 * 输入必须是按天粒度分桶的 SQL 聚合行。
 */
export function calcRevenuePeakFromBuckets(
  buckets: RevenueTrendBucketRow[],
  amountMapper: (amount: number) => number = (amount) => amount,
): number {
  if (buckets.length === 0) {
    return amountMapper(0);
  }

  return amountMapper(Math.max(...buckets.map((b) => b.amount)));
}

export function formatHourMinute(date: Date): string {
  return formatShanghaiTime(date.getTime());
}

export function normalizeRegionValues(region: unknown): string[] {
  if (!Array.isArray(region)) {
    return [];
  }

  return region
    .filter(
      (item): item is string | number =>
        typeof item === 'string' || typeof item === 'number',
    )
    .map((item) => String(item).trim())
    .filter(Boolean);
}

function mapRevenueTypeDistributionByCountMap(
  countMap: Map<string, number>,
  totalCount: number,
): Array<{ label: string; value: number }> {
  return REVENUE_TYPE_LABELS.map((label) => ({
    label,
    value:
      totalCount > 0
        ? Math.round(((countMap.get(label) ?? 0) / totalCount) * 100)
        : 0,
  }));
}
