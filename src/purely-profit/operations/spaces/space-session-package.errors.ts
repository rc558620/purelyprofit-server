// 空间套餐开台/读券：稳定业务错误码与中文文案载荷
// 码值契约与全局过滤器透传口径一致：前端按 code 分支，不按 message 匹配。
import { BadRequestException, ConflictException } from '@nestjs/common';

export const SPACE_SESSION_PACKAGE_ERROR_CODE = {
  PARAM_UPGRADE_REQUIRED: 'SPACE_SESSION_PACKAGE_PARAM_UPGRADE_REQUIRED',
  PARAM_INVALID: 'SPACE_SESSION_PACKAGE_PARAM_INVALID',
  RESOURCE_NOT_FOUND: 'SPACE_SESSION_PACKAGE_RESOURCE_NOT_FOUND',
  STATUS_ALREADY_USED: 'SPACE_SESSION_PACKAGE_STATUS_ALREADY_USED',
  STATUS_REFUNDING: 'SPACE_SESSION_PACKAGE_STATUS_REFUNDING',
  STATUS_REFUNDED: 'SPACE_SESSION_PACKAGE_STATUS_REFUNDED',
  STATUS_EXPIRED: 'SPACE_SESSION_PACKAGE_STATUS_EXPIRED',
  STATUS_SPACE_OCCUPIED: 'SPACE_SESSION_PACKAGE_STATUS_SPACE_OCCUPIED',
  RULE_SNAPSHOT_INVALID: 'SPACE_SESSION_PACKAGE_RULE_SNAPSHOT_INVALID',
  RULE_OPEN_QUOTE_INVALID: 'SPACE_SESSION_PACKAGE_RULE_OPEN_QUOTE_INVALID',
  RULE_SPACE_NOT_APPLICABLE: 'SPACE_SESSION_PACKAGE_RULE_SPACE_NOT_APPLICABLE',
  RULE_CAPACITY_EXCEEDED: 'SPACE_SESSION_PACKAGE_RULE_CAPACITY_EXCEEDED',
  RULE_GOODS_UNAVAILABLE: 'SPACE_SESSION_PACKAGE_RULE_GOODS_UNAVAILABLE',
  RULE_STOCK_NOT_ENOUGH: 'SPACE_SESSION_PACKAGE_RULE_STOCK_NOT_ENOUGH',
  RULE_ASSIGNMENT_INVALID: 'SPACE_SESSION_PACKAGE_RULE_ASSIGNMENT_INVALID',
  RULE_CONFLICT_PAYMENT: 'SPACE_SESSION_PACKAGE_RULE_CONFLICT_PAYMENT',
  RULE_IDEMPOTENCY_CONFLICT: 'SPACE_SESSION_PACKAGE_RULE_IDEMPOTENCY_CONFLICT',
  SYSTEM_STOCK_ROLLBACK: 'SPACE_SESSION_PACKAGE_SYSTEM_STOCK_ROLLBACK',
} as const;

export type SpaceSessionPackageErrorCode =
  (typeof SPACE_SESSION_PACKAGE_ERROR_CODE)[keyof typeof SPACE_SESSION_PACKAGE_ERROR_CODE];

export interface SpaceSessionPackageErrorPayload {
  code: SpaceSessionPackageErrorCode;
  message: string;
}

export const spaceSessionPackageError = (
  code: SpaceSessionPackageErrorCode,
  message: string,
): SpaceSessionPackageErrorPayload => ({ code, message });

export const spaceSessionPackageBadRequest = (
  code: SpaceSessionPackageErrorCode,
  message: string,
): BadRequestException =>
  new BadRequestException(spaceSessionPackageError(code, message));

export const spaceSessionPackageConflict = (
  code: SpaceSessionPackageErrorCode,
  message: string,
): ConflictException =>
  new ConflictException(spaceSessionPackageError(code, message));

/** 常见场景文案（集中维护，避免读券/开台/结算文案漂移） */
export const SPACE_SESSION_PACKAGE_MESSAGES = {
  UPGRADE_REQUIRED:
    '该团购券为空间套餐券，请升级收银端并重新读取券码后再确认开台',
  MISSING_IDEMPOTENCY:
    '空间套餐开台缺少幂等键，请升级收银端并重新读取券码后再确认开台',
  ORDER_NOT_FOUND: '团购券订单不存在或不属于当前门店',
  NOT_SPACE_PACKAGE: '该券单不是空间套餐券，请重新读取券码',
  CODE_MISMATCH: '券码与券单不一致，请重新读取券码',
  QUOTE_INVALID: '团购套餐凭证已失效或与当前空间不一致，请重新读取券码',
  SNAPSHOT_INVALID: '套餐内容信息缺失或异常，请联系门店处理',
  ALREADY_USED: '该团购券已使用',
  REFUNDING: '该团购券退款处理中，无法使用',
  REFUNDED: '该团购券已退款，无法使用',
  EXPIRED: '该团购券已过期',
  SPACE_NOT_APPLICABLE: '该团购券不适用于当前空间类型，无法开台',
  CAPACITY_EXCEEDED: '到店人数超过当前空间容量，无法开台',
  CONFLICT_PAYMENT:
    '团购套餐券不支持与会员卡、手工预付、续费抵扣或其他优惠叠加',
  IDEMPOTENCY_CONFLICT:
    '相同幂等键的请求参数不一致，请勿更换幂等键或用不同参数重复提交',
  CATERING_SCAN_ONLY: '该团购券为餐饮套餐券，请在扫码点餐录入页核销',
  GOODS_UNAVAILABLE_PREFIX: '套餐商品不可用',
  STOCK_SHORTAGE_PREFIX: '套餐商品库存不足',
} as const;
