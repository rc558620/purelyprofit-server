import type { TransformFnParams } from 'class-transformer';

export const MARKETING_PRODUCT_IMAGE_MAX_LENGTH = 300000;

/**
 * 从原始请求对象取值：全局开启 enableImplicitConversion 时，class-transformer 会先按
 * design:type=Number 把 '1e2' 转成 100 再传给 @Transform，必须用 obj[key] 原始值才能拦住非整数串。
 */
const readRawValue = ({ obj, key, value }: TransformFnParams): unknown => {
  if (obj && typeof obj === 'object' && key in (obj as object)) {
    return (obj as Record<string, unknown>)[key];
  }
  return value;
};

/** 严格整数转换：仅接受干净整数串，拒绝浮点与科学计数法字符串（B-4 fix） */
export function transformRequiredInt(
  params: TransformFnParams,
): number | string {
  const raw = readRawValue(params);
  if (raw === undefined || raw === null || raw === '') {
    return '';
  }
  if (typeof raw === 'number') return raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^-?\d+$/.test(trimmed)) return Number(trimmed);
    return raw; // 非干净整数串，留给 @IsInt 报错
  }
  // boolean / object 等非法类型统一给空串交给 @IsInt 拒绝，避免对象默认字符串化
  return '';
}

/** 可选严格整数转换：空值保持 undefined，非干净整数串留给 @IsInt 拒绝 */
export function transformOptionalStrictInt(
  params: TransformFnParams,
): number | string | undefined {
  const raw = readRawValue(params);
  if (raw === undefined || raw === null || raw === '') {
    return undefined;
  }
  if (typeof raw === 'number') return raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^-?\d+$/.test(trimmed)) return Number(trimmed);
    return raw;
  }
  return '';
}

/** 可清空整数转换：null/'' → null（B-1 fix，清空语义） */
export function transformNullableInt({
  value,
}: TransformFnParams): number | null | string | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  if (typeof value === 'number') return value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^-?\d+$/.test(trimmed)) return Number(trimmed);
    return value;
  }
  return String(value);
}

/** 可空元金额转换：null/'' → null（清空语义），number 原样透传 */
export function transformNullableYuan({
  value,
}: TransformFnParams): number | null | string | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  if (typeof value === 'number') return value;
  if (typeof value === 'string') {
    const n = Number(value);
    return Number.isFinite(n) ? n : value;
  }
  return String(value);
}

/** B-3 fix: 字符串 trim，让 MinLength/MaxLength 在 trim 后校验 */
export function trimString({ value }: TransformFnParams): string | undefined {
  if (typeof value === 'string') return value.trim();
  return value;
}

/**
 * 原始布尔值透传：绕过全局 enableImplicitConversion 对布尔属性的隐式转换。
 *
 * 背景：implicit conversion 会把字符串 "false" 转成 true（非空字符串为真），
 * 之后 @IsBoolean 仍能通过，商家「关闭开关」会被静默翻转成开启。
 * 这里直接取请求体原始值，把 "false" / 0 / 其它非法值留给 @IsBoolean 拒绝。
 */
export function transformRawBoolean({ obj, key }: TransformFnParams): unknown {
  const source = obj as Record<string, unknown> | null | undefined;
  return source?.[key];
}
