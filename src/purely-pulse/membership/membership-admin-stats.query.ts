import { Prisma } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import {
  getShanghaiDayStartMs,
  getShanghaiFullYear,
  getShanghaiMonthIndex,
  getShanghaiMonthStartMs,
  getShanghaiQuarterStartMs,
  getShanghaiWeekday,
  getShanghaiYearStartMs,
  getShanghaiYearStartMsForYear,
  makeShanghaiMs,
} from '../../shared/shanghai-time.utils';

/**
 * 会员详情统计取数层。
 *
 * 详情页的「会员运营统计」与「营业详情统计」原先各自发出多条高度重叠的聚合：
 * - 运营统计：6 条 `marketing_recharges.aggregate` 扫同一段索引区间；
 * - 营业统计：5 个周期 ×（当期分桶 + 环比汇总）共 10 条 `sale_orders` 查询。
 *
 * 这里把它们收敛为「一条条件聚合」与「一条分桶明细」：
 * - 充值：`SUM(...) FILTER (WHERE ...)` 一次产出 6 个周期的金额；
 * - 营业：按上海时区分桶各取一遍（日桶覆盖去年至今，小时桶只覆盖今天），
 *   周期汇总与环比在 Node 内滚动累加，避免重复扫同一批订单。
 *
 * 金额单位保持「分」，不在取数层做元转换。
 */

/**
 * Postgres 聚合列在驱动层的实际返回：
 * INTEGER 求和 / COUNT 返回 int8（bigint），NUMERIC 返回 Decimal，
 * 也可能因列类型变化回传字符串。统一在取数层转成 number。
 */
type RawInteger = bigint | number | Prisma.Decimal | string | null | undefined;

const toInteger = (value: RawInteger): number => {
  if (value === null || value === undefined) {
    return 0;
  }
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.round(numeric) : 0;
};

/** 充值统计的 6 个自然周期边界（上海时区换算后的 UTC 瞬间）。 */
export interface RechargePeriodRanges {
  todayStart: Date;
  todayEnd: Date;
  monthStart: Date;
  nextMonthStart: Date;
  quarterStart: Date;
  nextQuarterStart: Date;
  yearStart: Date;
  nextYearStart: Date;
  lastYearStart: Date;
  lastYearEnd: Date;
}

/** 会员详情统计用到的全部时间边界（含营业统计的周与环比周期）。 */
export interface MembershipStatsDateRanges extends RechargePeriodRanges {
  /** 周起始沿用「上海时区周日 00:00」，与改造前营业统计口径一致。 */
  weekStart: Date;
  prevTodayStart: Date;
  prevWeekStart: Date;
  prevMonthStart: Date;
  prevYearStart: Date;
  prevYearEnd: Date;
}

const DAY_MS = 86_400_000;

/**
 * 以「上海墙钟」推导会员详情统计所需的自然周期边界。
 *
 * 与改造前各服务内联的 `Date.UTC(...) - 8h` 写法结果一致，但统一走 shared 工具，
 * 避免两个统计服务各维护一份时区换算。周起始保持周日口径（未做语义变更）。
 */
export function buildMembershipStatsDateRanges(
  now: Date = new Date(),
): MembershipStatsDateRanges {
  const nowMs = now.getTime();
  const todayStartMs = getShanghaiDayStartMs(nowMs);
  const monthStartMs = getShanghaiMonthStartMs(nowMs);
  const quarterStartMs = getShanghaiQuarterStartMs(nowMs);
  const yearStartMs = getShanghaiYearStartMs(nowMs);

  const monthIndex = getShanghaiMonthIndex(monthStartMs);
  const quarterIndex = Math.floor(getShanghaiMonthIndex(quarterStartMs) / 3);
  const weekStartMs = todayStartMs - getShanghaiWeekday(todayStartMs) * DAY_MS;

  return {
    todayStart: new Date(todayStartMs),
    todayEnd: new Date(todayStartMs + DAY_MS),
    weekStart: new Date(weekStartMs),
    monthStart: new Date(monthStartMs),
    nextMonthStart: new Date(
      makeShanghaiMs(getShanghaiFullYear(monthStartMs), monthIndex + 1, 1),
    ),
    quarterStart: new Date(quarterStartMs),
    nextQuarterStart: new Date(
      makeShanghaiMs(
        getShanghaiFullYear(quarterStartMs),
        quarterIndex * 3 + 3,
        1,
      ),
    ),
    yearStart: new Date(yearStartMs),
    nextYearStart: new Date(
      getShanghaiYearStartMsForYear(getShanghaiFullYear(yearStartMs) + 1),
    ),
    lastYearStart: new Date(
      getShanghaiYearStartMsForYear(getShanghaiFullYear(yearStartMs) - 1),
    ),
    lastYearEnd: new Date(yearStartMs),
    prevTodayStart: new Date(todayStartMs - DAY_MS),
    prevWeekStart: new Date(weekStartMs - 7 * DAY_MS),
    prevMonthStart: new Date(
      makeShanghaiMs(getShanghaiFullYear(monthStartMs), monthIndex - 1, 1),
    ),
    prevYearStart: new Date(
      getShanghaiYearStartMsForYear(getShanghaiFullYear(yearStartMs) - 1),
    ),
    prevYearEnd: new Date(yearStartMs),
  };
}

/** 一条 SQL 产出的充值周期聚合（金额单位：分）。 */
export interface RechargePeriodSums {
  totalFen: number;
  totalCount: number;
  todayFen: number;
  monthFen: number;
  quarterFen: number;
  yearFen: number;
  lastYearFen: number;
}

interface RechargeSumsRow {
  total_amount: RawInteger;
  total_count: RawInteger;
  today_amount: RawInteger;
  month_amount: RawInteger;
  quarter_amount: RawInteger;
  year_amount: RawInteger;
  last_year_amount: RawInteger;
}

/**
 * 一次扫出 6 个周期的充值金额。
 *
 * 执行计划：`store_id = ? AND type = 'recharge'` 命中
 * `idx_marketing_recharges_store_type_created(store_id, type, created_at)`，
 * 过滤列全部落在索引内，只回表取 amount。
 */
export async function loadRechargePeriodSums(
  prisma: PrismaService,
  storeId: number,
  ranges: RechargePeriodRanges,
): Promise<RechargePeriodSums> {
  const rows = await prisma.$queryRaw<RechargeSumsRow[]>`
    SELECT
      COALESCE(SUM(amount), 0) AS total_amount,
      COUNT(*) AS total_count,
      COALESCE(SUM(amount) FILTER (
        WHERE created_at >= ${ranges.todayStart}
          AND created_at < ${ranges.todayEnd}
      ), 0) AS today_amount,
      COALESCE(SUM(amount) FILTER (
        WHERE created_at >= ${ranges.monthStart}
          AND created_at < ${ranges.nextMonthStart}
      ), 0) AS month_amount,
      COALESCE(SUM(amount) FILTER (
        WHERE created_at >= ${ranges.quarterStart}
          AND created_at < ${ranges.nextQuarterStart}
      ), 0) AS quarter_amount,
      COALESCE(SUM(amount) FILTER (
        WHERE created_at >= ${ranges.yearStart}
          AND created_at < ${ranges.nextYearStart}
      ), 0) AS year_amount,
      COALESCE(SUM(amount) FILTER (
        WHERE created_at >= ${ranges.lastYearStart}
          AND created_at < ${ranges.lastYearEnd}
      ), 0) AS last_year_amount
    FROM marketing_recharges
    WHERE store_id = ${storeId}
      AND type = 'recharge'
  `;

  const row = rows[0];
  return {
    totalFen: toInteger(row?.total_amount),
    totalCount: toInteger(row?.total_count),
    todayFen: toInteger(row?.today_amount),
    monthFen: toInteger(row?.month_amount),
    quarterFen: toInteger(row?.quarter_amount),
    yearFen: toInteger(row?.year_amount),
    lastYearFen: toInteger(row?.last_year_amount),
  };
}

/** 会员主表按等级汇总：数量 + 在途余额（金额单位：分）。 */
export interface CustomerTierRollupRow {
  tier: string;
  count: number;
  balanceFen: number;
}

interface CustomerTierRow {
  tier: string;
  tier_count: RawInteger;
  tier_balance: RawInteger;
}

/**
 * 会员数与各等级余额一次 GROUP BY 取回。
 *
 * `deleted_at IS NULL` 与商家端会员列表口径保持一致，命中
 * `(store_id, tier, updated_at) WHERE deleted_at IS NULL` 部分索引。
 */
export async function loadCustomerTierRollup(
  prisma: PrismaService,
  storeId: number,
): Promise<CustomerTierRollupRow[]> {
  const rows = await prisma.$queryRaw<CustomerTierRow[]>`
    SELECT
      tier::text AS tier,
      COUNT(*) AS tier_count,
      COALESCE(SUM(balance), 0) AS tier_balance
    FROM marketing_customers
    WHERE store_id = ${storeId}
      AND deleted_at IS NULL
    GROUP BY tier
  `;

  return rows.map((row) => ({
    tier: row.tier,
    count: toInteger(row.tier_count),
    balanceFen: toInteger(row.tier_balance),
  }));
}

/** 营业分桶粒度：小时只用于「今日」，日桶覆盖本月与环比窗口，月桶覆盖去年至今。 */
export type SaleBucketGranularity = 'hour' | 'day' | 'month';

/** 单个时间桶的营业汇总（金额单位：分，bucket 为上海时区桶起点）。 */
export interface SaleBucketRow {
  bucket: Date;
  salesFen: number;
  profitFen: number;
}

interface SaleBucketRawRow {
  bucket: Date;
  sales: RawInteger;
  profit: RawInteger;
}

interface LoadSaleBucketsOptions {
  storeId: number;
  granularity: SaleBucketGranularity;
  start: Date;
  end: Date;
}

/**
 * 按上海时区对齐的时间桶汇总销售与利润。
 *
 * `date` 列是 timestamp，先平移到上海墙钟再 `date_trunc`，最后平移回 UTC，
 * 保证桶边界与业务自然日/小时/月一致。范围过滤走
 * `(store_id, date DESC, id DESC)` 索引，`date_trunc` 只作用于过滤后的少量行。
 *
 * 性能要点：`granularity = 'month'` 时覆盖去年至今最多 ~24 行返回，
 * 相比原先一律用 `'day'`（最多 ~365 行）大幅减少 SQL 扫描与传输量。
 */
export async function loadStoreSaleBuckets(
  prisma: PrismaService,
  options: LoadSaleBucketsOptions,
): Promise<SaleBucketRow[]> {
  const { storeId, granularity, start, end } = options;
  const offsetSeconds = 8 * 60 * 60;

  const rows = await prisma.$queryRaw<SaleBucketRawRow[]>`
    SELECT
      date_trunc(${granularity}::text,
        so.date + (${offsetSeconds} * interval '1 second')
      ) - (${offsetSeconds} * interval '1 second') AS bucket,
      COALESCE(SUM(so.total_revenue), 0) AS sales,
      COALESCE(SUM(so.total_profit), 0) AS profit
    FROM sale_orders so
    WHERE so.store_id = ${storeId}
      AND so.date >= ${start}
      AND so.date <= ${end}
    GROUP BY 1
    ORDER BY 1 ASC
  `;

  return rows.map((row) => ({
    bucket: row.bucket,
    salesFen: toInteger(row.sales),
    profitFen: toInteger(row.profit),
  }));
}
