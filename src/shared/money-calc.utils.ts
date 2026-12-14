import Decimal from 'decimal.js';

import { roundDecimalToNumber } from './money-decimal.utils';
import type { Money } from './money.utils';

export function calcPercentChange(
  current: number,
  previous: number,
): number | null {
  if (previous === 0) {
    return null;
  }

  return roundDecimalToNumber(
    new Decimal(current).minus(previous).div(previous).mul(100),
    2,
  );
}

/**
 * 利润环比的业务口径。
 *
 * - `normal`：上期为非负，普通增长率（正 = 变好）；
 * - `reduced_loss`：上期为亏、本期仍亏但亏得更少（减亏）；
 * - `worsened_loss`：上期为亏、本期亏得更多（增亏）；
 * - `turned_profit`：上期为亏、本期转盈（扭亏）。
 */
export type ProfitCompareType =
  | 'normal'
  | 'reduced_loss'
  | 'worsened_loss'
  | 'turned_profit';

export interface ProfitCompareResult {
  percent: number | null;
  type: ProfitCompareType | null;
}

/**
 * 净利润环比：上期为负（亏损）时不能直接用「当前 / 上期」的普通增长率。
 *
 * 普通公式在负基期下方向会反：上期亏 100、本期亏 50 会算出 −50%（显示为下降），
 * 亏到 200 反而算出 +100%（显示为上升）。这里改为按「亏损额的绝对值」做分母，
 * 让百分比符号始终表示「变好 / 变差」，并由 type 交给前端显示减亏 / 增亏 / 扭亏。
 * 上期为 0 时依旧无法计算，返回 null。
 */
export function calcProfitCompare(
  current: number,
  previous: number,
): ProfitCompareResult {
  if (previous === 0) {
    return { percent: null, type: null };
  }

  if (previous > 0) {
    return { percent: calcPercentChange(current, previous), type: 'normal' };
  }

  const percent = roundDecimalToNumber(
    new Decimal(current).minus(previous).div(Math.abs(previous)).mul(100),
    2,
  );

  if (current >= 0) {
    return { percent, type: 'turned_profit' };
  }

  if (current > previous) {
    return { percent, type: 'reduced_loss' };
  }

  if (current < previous) {
    return { percent, type: 'worsened_loss' };
  }

  return { percent, type: 'normal' };
}

export function calcPercentOfTotal(amount: number, total: number): number {
  if (total === 0) {
    return 0;
  }

  return roundDecimalToNumber(new Decimal(amount).div(total).mul(100), 2);
}

export function calcRatioPercent(
  numerator: number,
  denominator: number,
  precision = 2,
): number {
  if (denominator <= 0) {
    return 0;
  }

  return roundDecimalToNumber(
    new Decimal(numerator).div(denominator).mul(100),
    precision,
  );
}

/**
 * 计算两个百分率之间的百分点差值（如利润率从 30% 变为 40%，差值为 10）。
 * 适用于 profitRate、costRate 等本身已是百分比的表达式的变化量。
 * 不适用于金额环比变化率（金额环比应使用 calcPercentChange）。
 */
export function calcPercentPointDiff(
  currentPercent: number,
  previousPercent: number,
): number {
  return roundDecimalToNumber(
    new Decimal(currentPercent).minus(previousPercent),
    2,
  );
}

export function calcPercentChangeWithFallback(
  current: number,
  previous: number,
  options?: {
    fallback?: number | null;
    absoluteBase?: boolean;
    precision?: number;
  },
): number | null {
  const fallback = options?.fallback ?? null;
  const precision = options?.precision ?? 1;
  const base = options?.absoluteBase ? Math.abs(previous) : previous;

  if (base === 0) {
    return fallback;
  }

  return roundDecimalToNumber(
    new Decimal(current - previous).div(base).mul(100),
    precision,
  );
}

/**
 * 计算两个 Money 的比值（收入/支出 = 1.23x），保留两位小数。
 * 适用于收支比等"金额 A / 金额 B"场景，分母为 0 时返回 null。
 * 所有金额运算统一走 Money（分），最终结果统一 Decimal 四舍五入。
 */
export function calcMoneyRatio(
  numerator: Money,
  denominator: Money,
): number | null {
  if (denominator.isZero()) {
    return null;
  }

  return roundDecimalToNumber(
    new Decimal(numerator.toDbCents()).div(denominator.toDbCents()),
    2,
  );
}
