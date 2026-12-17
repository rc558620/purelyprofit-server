import { SetMetadata } from '@nestjs/common';

/**
 * 业态断言类型。
 * - 'catering'：仅餐饮门店可访问
 * - 'general'：仅非餐饮门店可访问
 * - 'any'：餐饮或非餐饮任一已确认业态可访问（业态未知/门店不存在仍拒绝）
 */
export type BusinessModeRequirement = 'catering' | 'general' | 'any';

export const BUSINESS_MODE_KEY = 'businessModeRequirement';

/**
 * 装饰器：声明当前接口需要满足的门店业态。
 *
 * 用法示例：
 * ```ts
 * @RequireBusinessMode('general') // 仅非餐饮门店可访问
 * @RequireBusinessMode('catering') // 仅餐饮门店可访问
 * @RequireBusinessMode('any') // 餐饮/非餐饮均可访问，但不能绕过未知业态拒绝
 * ```
 *
 * 需配合 `BusinessModeGuard` 使用。
 */
export const RequireBusinessMode = (mode: BusinessModeRequirement) =>
  SetMetadata(BUSINESS_MODE_KEY, mode);
