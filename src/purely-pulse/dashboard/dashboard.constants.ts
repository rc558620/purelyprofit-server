import type { BusinessAnalysisPeriod } from '../../purely-profit/dashboard/business-analysis/dto/business-analysis-query.dto';
import type {
  PulseDashboardPeriodValue,
  PulseHomeRevenuePeriodValue,
} from './dto/pulse-dashboard-query.dto';

export const DASHBOARD_PERIOD_TODAY = 'today';
export const DASHBOARD_PERIOD_WEEK = 'week';
export const DASHBOARD_PERIOD_MONTH = 'month';
export const DASHBOARD_PERIOD_YEAR = 'year';
export const HOME_REVENUE_PERIOD_SEASON = 'season';

export const PERIOD_ORDER_LABEL: Record<PulseDashboardPeriodValue, string> = {
  today: '今日订单数',
  week: '本周订单数',
  month: '本月订单数',
  year: '今年订单数',
};

export const PERIOD_PROFIT_LABEL: Record<PulseDashboardPeriodValue, string> = {
  today: '今日净利润 (元)',
  week: '本周净利润 (元)',
  month: '本月净利润 (元)',
  year: '今年净利润 (元)',
};

export const DEFAULT_DASHBOARD_OVERVIEW_PERIOD: PulseDashboardPeriodValue =
  DASHBOARD_PERIOD_TODAY;
export const DEFAULT_DASHBOARD_STORES_PERIOD: PulseDashboardPeriodValue =
  DASHBOARD_PERIOD_MONTH;
export const DEFAULT_DASHBOARD_ANALYSIS_PERIOD: BusinessAnalysisPeriod =
  DASHBOARD_PERIOD_MONTH;

export const DEFAULT_HOME_REVENUE_PERIOD: PulseHomeRevenuePeriodValue =
  DASHBOARD_PERIOD_MONTH;
export const DEFAULT_REVENUE_DETAIL_PERIOD: PulseHomeRevenuePeriodValue =
  DASHBOARD_PERIOD_MONTH;
export const REVENUE_DETAIL_SINGLE_DAY_PERIOD: PulseHomeRevenuePeriodValue =
  DASHBOARD_PERIOD_TODAY;
export const REVENUE_DETAIL_RANGE_PERIOD: PulseHomeRevenuePeriodValue =
  DASHBOARD_PERIOD_MONTH;

/** 收入明细记录分页：默认页大小与上限（与前端「加载更多」步长对齐） */
export const PULSE_REVENUE_DETAIL_DEFAULT_PAGE_SIZE = 10;
export const PULSE_REVENUE_DETAIL_MAX_PAGE_SIZE = 100;

/**
 * 收入明细页码上限。
 *
 * OFFSET 分页下 `page=100000` 会让数据库丢弃近百万行再返回一页；
 * 周期内的记录量远小于 1000 × pageSize，这里直接拒绝越界页码，
 * 避免恶意深翻页把数据库拖慢。
 */
export const PULSE_REVENUE_DETAIL_MAX_PAGE = 1000;

export const UNKNOWN_REGION_LABEL = '未知';
export const EMPTY_REGION_PLACEHOLDER = '--';

/** 在线趋势 sparkline 的采样点数（最近 N 个小时的活跃人数） */
export const ONLINE_TREND_HOURS = 10;

export const REVENUE_MONTHLY_LABEL = '月卡会员';
export const REVENUE_QUARTERLY_LABEL = '季度会员';
export const REVENUE_YEARLY_LABEL = '年卡会员';
export const REVENUE_LIFETIME_LABEL = 'AGES会员';
export const REVENUE_FALLBACK_LABEL = '其他充值';

export const REVENUE_TYPE_LABELS = [
  REVENUE_MONTHLY_LABEL,
  REVENUE_QUARTERLY_LABEL,
  REVENUE_YEARLY_LABEL,
  REVENUE_LIFETIME_LABEL,
  REVENUE_FALLBACK_LABEL,
] as const;

export const DASHBOARD_TREND_TODAY_BUCKET_HOURS = [
  8, 10, 12, 14, 16, 18, 20, 22,
] as const;
export const DASHBOARD_TREND_TODAY_BUCKET_LABELS =
  DASHBOARD_TREND_TODAY_BUCKET_HOURS.map(
    (hour) => `${String(hour).padStart(2, '0')}:00`,
  );
export const DASHBOARD_TREND_YEAR_MONTH_LABELS = Array.from(
  { length: 12 },
  (_, index) => `${index + 1}月`,
);
