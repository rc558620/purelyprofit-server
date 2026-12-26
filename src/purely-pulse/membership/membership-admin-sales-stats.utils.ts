// 营业详情统计的纯计算工具：同期对比窗口、时间桶切片/汇总与金额/标签格式化。
import {
  formatShanghaiDayLabel,
  getShanghaiHour,
  getShanghaiMonth,
  getShanghaiMonthStartMs,
} from '../../shared/shanghai-time.utils';
import type {
  MembershipStatsDateRanges,
  SaleBucketRow,
} from './membership-admin-stats.query';

/** 一段区间内的营业汇总（金额单位：分）。 */
export interface SaleAmounts {
  salesFen: number;
  profitFen: number;
}

/** 数据点标签粒度：小时只用于「今日」，月用于「本年 / 去年」。 */
export type SaleBucketLabel = 'hour' | 'day' | 'month';

/** 同期对比窗口（左闭右开，UTC 毫秒）。 */
export interface CompareWindow {
  startMs: number;
  endMs: number;
}

/** 今日 / 本周 / 本月 / 今年的同期对比窗口。 */
export interface SalesCompareWindows {
  today: CompareWindow;
  week: CompareWindow;
  month: CompareWindow;
  /** 年度同期窗口；`yearPartialMonthStartMs` 为最后一个月（按月桶不可切分）的起点。 */
  year: CompareWindow;
  yearPartialMonthStartMs: number;
}

const EMPTY_AMOUNTS: SaleAmounts = { salesFen: 0, profitFen: 0 };

/**
 * 日桶覆盖的起始时间：取「上月 1 日」与「上周开始」的较早者。
 *
 * 原先用日桶覆盖「去年 1 月至今」（~365 天），但只有 year / lastYear 需要月粒度，
 * 已改由月桶覆盖。日桶只需覆盖本月日粒度展示 + 本周 / 本月同期对比窗口
 * （上月同期按天截断，需要覆盖到上月 1 日）。
 * `prevMonthStart` 通常比 `prevWeekStart` 更早，取 min 保证上周同期也完整覆盖。
 */
export function resolveDailyBucketStart(
  ranges: MembershipStatsDateRanges,
): Date {
  const prevMonthMs = ranges.prevMonthStart.getTime();
  const prevWeekMs = ranges.prevWeekStart.getTime();
  return prevMonthMs <= prevWeekMs
    ? ranges.prevMonthStart
    : ranges.prevWeekStart;
}

/**
 * 构建「上一周期同期」窗口：把当期已过时长平移到上一周期起点。
 *
 * 例：本周一 00:00 至此刻，对比上周一 00:00 至上周同一时刻。
 * 以 boundaryEnd 截断（如本月比上月长时，避免上一周期窗口越过上月末尾）。
 *
 * 与 Pulse 首页 / 营收明细的等长时间窗口环比口径一致。
 */
function buildEqualLengthPreviousWindow(
  previousStart: Date,
  currentStart: Date,
  nowMs: number,
  boundaryEnd: Date,
): CompareWindow {
  const elapsedMs = Math.max(0, nowMs - currentStart.getTime());
  return {
    startMs: previousStart.getTime(),
    endMs: Math.min(previousStart.getTime() + elapsedMs, boundaryEnd.getTime()),
  };
}

/** 一次性推导 4 个周期的同期对比窗口（today / week / month / year）。 */
export function buildSalesCompareWindows(
  ranges: MembershipStatsDateRanges,
  nowMs: number,
): SalesCompareWindows {
  const year = buildEqualLengthPreviousWindow(
    ranges.prevYearStart,
    ranges.yearStart,
    nowMs,
    ranges.yearStart,
  );

  return {
    today: buildEqualLengthPreviousWindow(
      ranges.prevTodayStart,
      ranges.todayStart,
      nowMs,
      ranges.todayStart,
    ),
    week: buildEqualLengthPreviousWindow(
      ranges.prevWeekStart,
      ranges.weekStart,
      nowMs,
      ranges.weekStart,
    ),
    month: buildEqualLengthPreviousWindow(
      ranges.prevMonthStart,
      ranges.monthStart,
      nowMs,
      ranges.monthStart,
    ),
    year,
    // 年度同期：完整月走月桶，最后被当前时刻截断的自然月走日桶补足
    yearPartialMonthStartMs: getShanghaiMonthStartMs(year.endMs),
  };
}

/**
 * 将分（整数）格式化为元展示字符串，去除尾随零。
 *
 * 轻量实现：分→元只需 ÷100 并截断到两位小数，不需要 Decimal 精度。
 * 原实现用 `new Decimal(amountFen).div(100)` 在循环中逐行构造对象，
 * 数据点多时开销较高；`toFixed(2)` + 尾零清理结果完全一致。
 */
export function fenToDisplay(amountFen: number): string {
  const yuanStr = (amountFen / 100).toFixed(2);
  return yuanStr.replace(/\.00$/, '').replace(/(\.\d)0$/, '$1');
}

/** 取区间 [start, end) 内的桶（桶起点为上海时区自然边界，半开区间即可精确切分）。 */
export function sliceBuckets(
  rows: SaleBucketRow[],
  startMs: number,
  endMs: number,
): SaleBucketRow[] {
  return rows.filter((row) => {
    const bucketMs = row.bucket.getTime();
    return bucketMs >= startMs && bucketMs < endMs;
  });
}

/** 汇总区间 [start, end) 内的桶金额（分）。 */
export function sumBuckets(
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

/** 根据粒度格式化时间桶标签（桶起点已是上海时区对齐的 UTC 瞬间）。 */
export function formatSaleBucketLabel(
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
