// 非餐饮团购套餐（空间套餐）的共享边界常量与类型（与餐饮 packageItems 互斥）
export const SPACE_PACKAGE_POLICY_VALUES = [
  'no_fee',
  'waived',
  'included_minutes',
  'separately_timed',
] as const;
export type SpacePackagePolicyValue =
  (typeof SPACE_PACKAGE_POLICY_VALUES)[number];

/** 套餐内容行类型：goods=实物商品（关联本店 Product）/ service=门店维护的服务项目 */
export const SPACE_PACKAGE_LINE_KIND_VALUES = ['goods', 'service'] as const;
export type SpacePackageLineKindValue =
  (typeof SPACE_PACKAGE_LINE_KIND_VALUES)[number];

/** 模板最多行数（与餐饮套餐共用口径） */
export const MARKETING_SPACE_PACKAGE_MAX_LINES = 50;
/** 单行套餐规格选项上限（与餐饮固定套餐一致） */
export const MARKETING_SPACE_PACKAGE_MAX_SPEC_OPTIONS = 20;
/** 单行每份数量上限（正整数） */
export const MARKETING_SPACE_PACKAGE_MAX_QUANTITY = 999;
/** 购买展开后的总量上限（quantityPerPack × purchaseQuantity） */
export const MARKETING_SPACE_PACKAGE_MAX_TOTAL_QUANTITY = 999;
/** 服务单次参考分钟上限 */
export const MARKETING_SPACE_PACKAGE_MAX_SERVICE_MINUTES = 1440;
/** 含时规则包含分钟数上限 */
export const MARKETING_SPACE_PACKAGE_MAX_INCLUDED_MINUTES = 525600;
/** 服务名称长度上限 */
export const MARKETING_SPACE_PACKAGE_SERVICE_NAME_MAX_LENGTH = 100;
/** 使用说明长度上限 */
export const MARKETING_SPACE_PACKAGE_USAGE_NOTES_MAX_LENGTH = 500;
/** 金额（元）最多两位小数的文本校验 */
export const SPACE_PACKAGE_YUAN_PATTERN = /^\d+(\.\d{1,2})?$/;

/** 空间规则中文说明（用于提示与摘要） */
export const SPACE_PACKAGE_POLICY_LABELS: Record<
  SpacePackagePolicyValue,
  string
> = {
  no_fee: '不收空间费',
  waived: '本次免空间费',
  included_minutes: '含时（超时另计）',
  separately_timed: '空间费另计',
};

export const isSpacePackagePolicyValue = (
  value: unknown,
): value is SpacePackagePolicyValue =>
  typeof value === 'string' &&
  (SPACE_PACKAGE_POLICY_VALUES as readonly string[]).includes(value);
