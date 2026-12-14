import {
  formatShanghaiDayLabel,
  formatShanghaiYearMonth,
  getShanghaiYear,
} from '../../shared/shanghai-time.utils';

/** 推广序列的分桶粒度。 */
export type PromoSeriesGranularity = 'day' | 'month' | 'year';

/** 单条推广成交记录（金额为整数分）。 */
export type PromoMetricRecord = {
  recordAt: Date;
  chargedAmount: number;
};

export type AdminPromoPeriodRecord = {
  label: string;
  orders: number;
  revenue: number;
};

export type AdminPromoSeries = Record<
  PromoSeriesGranularity,
  AdminPromoPeriodRecord[]
>;

/**
 * 一次遍历同时产出 day / month / year 三组序列。
 * 原实现对每个合伙人跑三遍分桶，且每行构造两次 Decimal；金额是整数分，直接累加即可。
 */
export function buildPromoSeriesForAll(
  metrics: PromoMetricRecord[],
): AdminPromoSeries {
  const day = new Map<string, AdminPromoPeriodRecord>();
  const month = new Map<string, AdminPromoPeriodRecord>();
  const year = new Map<string, AdminPromoPeriodRecord>();

  for (const metric of metrics) {
    addPromoBucket(
      day,
      buildPromoSeriesLabel(metric.recordAt, 'day'),
      metric.chargedAmount,
    );
    addPromoBucket(
      month,
      buildPromoSeriesLabel(metric.recordAt, 'month'),
      metric.chargedAmount,
    );
    addPromoBucket(
      year,
      buildPromoSeriesLabel(metric.recordAt, 'year'),
      metric.chargedAmount,
    );
  }

  return {
    day: sortPromoSeries(day, 'day'),
    month: sortPromoSeries(month, 'month'),
    year: sortPromoSeries(year, 'year'),
  };
}

export function addPromoBucket(
  bucketMap: Map<string, AdminPromoPeriodRecord>,
  label: string,
  chargedAmount: number,
  count = 1,
): void {
  const current = bucketMap.get(label);
  if (current) {
    current.orders += count;
    current.revenue += chargedAmount;
    return;
  }

  bucketMap.set(label, { label, orders: count, revenue: chargedAmount });
}

export function sortPromoSeries(
  bucketMap: Map<string, AdminPromoPeriodRecord>,
  granularity: PromoSeriesGranularity,
): AdminPromoPeriodRecord[] {
  return [...bucketMap.values()].sort((left, right) => {
    const leftTs = parsePromoSeriesLabel(left.label, granularity);
    const rightTs = parsePromoSeriesLabel(right.label, granularity);
    return leftTs - rightTs;
  });
}

function buildPromoSeriesLabel(
  date: Date,
  granularity: PromoSeriesGranularity,
): string {
  const ms = date.getTime();
  if (granularity === 'year') {
    return `${getShanghaiYear(ms)}`;
  }

  if (granularity === 'month') {
    return formatShanghaiYearMonth(ms);
  }

  return formatShanghaiDayLabel(ms);
}

function parsePromoSeriesLabel(
  label: string,
  granularity: PromoSeriesGranularity,
): number {
  if (granularity === 'year') {
    return Number.parseInt(label, 10) || 0;
  }

  if (granularity === 'month') {
    const [yearText, monthText] = label.split('-');
    const year = Number.parseInt(yearText, 10) || 0;
    const month = Number.parseInt(monthText, 10) || 0;
    return year * 100 + month;
  }

  const [monthText, dayText] = label.split('/');
  const month = Number.parseInt(monthText, 10) || 0;
  const day = Number.parseInt(dayText, 10) || 0;
  return month * 100 + day;
}
