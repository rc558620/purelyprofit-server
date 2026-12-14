import Decimal from 'decimal.js';

/**
 * 金额链路的底层数值解析与舍入工具。
 *
 * 这里只处理「原始数值 → Decimal → 安全整数」的转换，
 * 不包含任何业务含义，供 Money 值对象与百分比计算共用。
 */

export type DecimalLike = Decimal | { toString(): string };
export type MoneyDbCentsInput = number | DecimalLike;

export function parseFiniteNumber(value: number, fieldName: string): Decimal {
  if (!Number.isFinite(value)) {
    throw new RangeError(`${fieldName}必须是有限数字`);
  }

  return new Decimal(value);
}

export function parseDecimalLike(
  value: MoneyDbCentsInput,
  fieldName: string,
): Decimal {
  if (typeof value === 'number') {
    return parseFiniteNumber(value, fieldName);
  }

  const decimalValue = new Decimal(value.toString());
  if (!decimalValue.isFinite()) {
    throw new RangeError(`${fieldName}必须是有限数字`);
  }

  return decimalValue;
}

export function toSafeInteger(value: Decimal, fieldName: string): number {
  if (!value.isInteger()) {
    throw new RangeError(`${fieldName}必须是整数`);
  }

  const integerValue = value.toNumber();
  if (!Number.isSafeInteger(integerValue)) {
    throw new RangeError(`${fieldName}超出安全整数范围`);
  }

  return integerValue;
}

export function roundDecimalToNumber(
  value: Decimal,
  precision: number,
): number {
  return value.toDecimalPlaces(precision, Decimal.ROUND_HALF_UP).toNumber();
}
