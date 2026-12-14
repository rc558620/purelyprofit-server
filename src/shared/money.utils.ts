import Decimal from 'decimal.js';

import {
  parseDecimalLike,
  parseFiniteNumber,
  toSafeInteger,
  type MoneyDbCentsInput,
} from './money-decimal.utils';

export type { DecimalLike, MoneyDbCentsInput } from './money-decimal.utils';
export * from './money-calc.utils';

function roundToCentsFromYuan(yuan: number): number {
  return toSafeInteger(
    parseFiniteNumber(yuan, '前端元金额')
      .mul(100)
      .toDecimalPlaces(0, Decimal.ROUND_HALF_UP),
    '数据库分金额',
  );
}

function assertDbCents(value: MoneyDbCentsInput): number {
  return toSafeInteger(parseDecimalLike(value, '数据库分金额'), '数据库分金额');
}

/**
 * 严格金额值对象：全仓金额链路只允许使用这一种方法。
 *
 * 设计约束：
 * 1. 内部状态永远存“数据库分金额 Int”；
 * 2. 前端入站只允许 `Money.fromInputYuan()`；
 * 3. 数据库/Prisma/SQL 出站只允许 `Money.fromDbCents()`；
 * 4. 接口响应只允许 `money.toOutputYuan()`；
 * 5. 禁止继续使用裸 `number` 在业务主链路里表达金额语义。
 */
export class Money {
  private constructor(private readonly dbCentsValue: number) {}

  static zero(): Money {
    return new Money(0);
  }

  /**
   * 仅用于前端请求 DTO、表单输入、手工录入的“元”金额。
   */
  static fromInputYuan(yuan: number): Money {
    return new Money(roundToCentsFromYuan(yuan));
  }

  /**
   * 仅用于数据库字段、Prisma 聚合结果、SQL SUM 结果等"分"金额。
   * 若传入非整数分，直接报错，避免把元误当分静默吞掉。
   *
   * ─── 整数快路径 ───────────────────────────────────────────────
   * 数据库 Int 字段与 Prisma SUM(number) 走 `typeof number + isSafeInteger`
   * 直接构造，省掉一次 Decimal 解析。分金额在链路里恒为整数分，
   * 该快路径与原 `assertDbCents` 的校验语义一致：
   * 非整数 / NaN / 超出安全整数范围仍会落到 Decimal 分支并按原文案抛错。
   * 交班页这类按行循环（数千行 × 多次转分）的链路，该分支是主要 CPU 成本。
   */
  static fromDbCents(cents: MoneyDbCentsInput): Money {
    if (typeof cents === 'number' && Number.isSafeInteger(cents)) {
      return new Money(cents);
    }

    return new Money(assertDbCents(cents));
  }

  /**
   * 从纯利豆数量换算为 Money。
   * 业务规则：1 豆 = 1 元 = 100 分。
   * 全仓"豆→金额"换算只允许使用此方法，禁止在业务代码中手写 ×100。
   */
  static fromBeanAmount(beanAmount: MoneyDbCentsInput): Money {
    const cents = parseDecimalLike(beanAmount, '纯利豆数量').mul(100);
    return new Money(
      toSafeInteger(
        cents.toDecimalPlaces(0, Decimal.ROUND_HALF_UP),
        '数据库分金额',
      ),
    );
  }

  /** 返回两个 Money 中较大者 */
  static max(a: Money, b: Money): Money {
    return a.dbCentsValue >= b.dbCentsValue ? a : b;
  }

  /** 返回两个 Money 中较小者 */
  static min(a: Money, b: Money): Money {
    return a.dbCentsValue <= b.dbCentsValue ? a : b;
  }

  static sum(values: Iterable<Money>): Money {
    let totalCents = 0;

    for (const value of values) {
      totalCents += value.dbCentsValue;
    }

    return new Money(totalCents);
  }

  add(other: Money): Money {
    return new Money(this.dbCentsValue + other.dbCentsValue);
  }

  subtract(other: Money): Money {
    return new Money(this.dbCentsValue - other.dbCentsValue);
  }

  /** 减法后下限为零，避免出现负金额 */
  subtractClampedToZero(other: Money): Money {
    return new Money(Math.max(0, this.dbCentsValue - other.dbCentsValue));
  }

  /**
   * 金额 × 乘数。
   *
   * ─── 整数乘数快路径 ───────────────────────────────────────────
   * 商城/交班/空间链路里最常见的乘数是「数量」（数据库 Int，恒为整数）。
   * 整数分 × 整数 = 精确整数，`toDecimalPlaces(0, ROUND_HALF_UP)` 恒等于原值，
   * 因此可直接整数相乘，结果与被替换的 Decimal 计算逐分等价；
   * 仅在乘数非整数或乘积超出安全整数范围时回退 Decimal 路线。
   */
  multiply(multiplier: number): Money {
    if (Number.isSafeInteger(multiplier)) {
      const product = this.dbCentsValue * multiplier;
      if (Number.isSafeInteger(product)) {
        return new Money(product);
      }
    }

    const decimalMultiplier = parseFiniteNumber(multiplier, '金额乘数');

    return new Money(
      toSafeInteger(
        new Decimal(this.dbCentsValue)
          .mul(decimalMultiplier)
          .toDecimalPlaces(0, Decimal.ROUND_HALF_UP),
        '数据库分金额',
      ),
    );
  }

  divide(divisor: number): Money {
    const decimalDivisor = parseFiniteNumber(divisor, '金额除数');
    if (decimalDivisor.isZero()) {
      throw new RangeError('金额除数不能为 0');
    }

    return new Money(
      toSafeInteger(
        new Decimal(this.dbCentsValue)
          .div(decimalDivisor)
          .toDecimalPlaces(0, Decimal.ROUND_HALF_UP),
        '数据库分金额',
      ),
    );
  }

  /**
   * 乘法后向上取整到分。
   * 适用于"计时费 = 分钟数 / 60 × 时薪"且金额向上取整到分的场景。
   * 内部用 Decimal 运算，避免浮点误差；最终 ceil 到整数分。
   */
  multiplyCeilToCent(multiplier: number): Money {
    const decimalMultiplier = parseFiniteNumber(multiplier, '金额乘数');

    return new Money(
      toSafeInteger(
        new Decimal(this.dbCentsValue)
          .mul(decimalMultiplier)
          .toDecimalPlaces(0, Decimal.ROUND_CEIL),
        '数据库分金额',
      ),
    );
  }

  /**
   * 按金额和单价换算出可购买的完整单位数，向下取整。
   * 适用于"续费分钟数 = 金额 / 时薪 × 60"且向下取整到分钟的场景。
   * 返回整数，至少为 0。
   */
  calcWholeUnitsFloor(unitPrice: Money, unitSize: number): number {
    if (unitPrice.isZero() || unitPrice.isNegative()) {
      return 0;
    }
    if (unitSize <= 0) {
      return 0;
    }
    if (this.isZero() || this.isNegative()) {
      return 0;
    }

    const decimalUnitSize = parseFiniteNumber(unitSize, '单位大小');
    const result = new Decimal(this.dbCentsValue)
      .div(unitPrice.dbCentsValue)
      .mul(decimalUnitSize)
      .toDecimalPlaces(0, Decimal.ROUND_FLOOR);

    const units = result.toNumber();
    return Math.max(0, units);
  }

  abs(): Money {
    return new Money(Math.abs(this.dbCentsValue));
  }

  negate(): Money {
    return new Money(-this.dbCentsValue);
  }

  compare(other: Money): number {
    return this.dbCentsValue - other.dbCentsValue;
  }

  equals(other: Money): boolean {
    return this.dbCentsValue === other.dbCentsValue;
  }

  greaterThan(other: Money): boolean {
    return this.dbCentsValue > other.dbCentsValue;
  }

  greaterThanOrEqual(other: Money): boolean {
    return this.dbCentsValue >= other.dbCentsValue;
  }

  lessThan(other: Money): boolean {
    return this.dbCentsValue < other.dbCentsValue;
  }

  lessThanOrEqual(other: Money): boolean {
    return this.dbCentsValue <= other.dbCentsValue;
  }

  isZero(): boolean {
    return this.dbCentsValue === 0;
  }

  isPositive(): boolean {
    return this.dbCentsValue > 0;
  }

  isNegative(): boolean {
    return this.dbCentsValue < 0;
  }

  /**
   * 仅用于数据库写入、缓存存储、内部断言，不允许直接返回给前端。
   */
  toDbCents(): number {
    return this.dbCentsValue;
  }

  /**
   * 仅用于接口响应、页面展示、日志输出。
   *
   * 内部状态是整数分，÷100 后最多两位小数，`toDecimalPlaces(2)` 恒为无操作，
   * 因此直接做双精度除法即可得到与「Decimal 精确除法 → toNumber」完全一致的数值，
   * 省掉每次输出的 Decimal 构造与舍入。需要定长字符串时仍走 toFixedOutputYuan。
   */
  toOutputYuan(): number {
    return this.dbCentsValue / 100;
  }

  toFixedOutputYuan(): string {
    return new Decimal(this.dbCentsValue).div(100).toFixed(2);
  }
}
