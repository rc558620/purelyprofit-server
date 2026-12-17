// 固定套餐模板与购券展开的共享边界常量（与录入订单单行/行数上限对齐）
export const MARKETING_PACKAGE_MAX_ITEMS = 50;
export const MARKETING_PACKAGE_MAX_SPEC_OPTIONS = 20;
export const MARKETING_PACKAGE_MAX_QUANTITY = 999;
/** 每份套餐购买份数上限（与 purelyClub 团购券单次下单上限 99 保持一致） */
export const MARKETING_PACKAGE_MAX_PURCHASE_QUANTITY = 99;
/** 未配置 validDays 时的默认有效期天数（与营销团购券既有默认 7 天一致） */
export const MARKETING_PACKAGE_DEFAULT_VALID_DAYS = 7;
