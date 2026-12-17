// 纯利宝餐饮团购券（读券/报价/核销）业务错误码与异常构造：统一 code + 中文 message，前端按 code 分支
import { BadRequestException, NotFoundException } from '@nestjs/common';

/** 纯利宝餐饮团购券业务错误码表（码值发布后不可修改，只允许追加） */
export const MANUAL_ENTRY_VOUCHER_ERROR_CODE = {
  PARAM_INVALID: 'MANUAL_ENTRY_VOUCHER_PARAM_INVALID',
  NOT_FOUND: 'MANUAL_ENTRY_VOUCHER_NOT_FOUND',
  STORE_MISMATCH: 'MANUAL_ENTRY_VOUCHER_STORE_MISMATCH',
  USAGE_MISMATCH: 'MANUAL_ENTRY_VOUCHER_USAGE_MISMATCH',
  PLATFORM_UNSUPPORTED: 'MANUAL_ENTRY_VOUCHER_PLATFORM_UNSUPPORTED',
  UNPAID: 'MANUAL_ENTRY_VOUCHER_UNPAID',
  USED: 'MANUAL_ENTRY_VOUCHER_USED',
  EXPIRED: 'MANUAL_ENTRY_VOUCHER_EXPIRED',
  REFUNDING: 'MANUAL_ENTRY_VOUCHER_REFUNDING',
  REFUNDED: 'MANUAL_ENTRY_VOUCHER_REFUNDED',
  PACKAGE_MISSING: 'MANUAL_ENTRY_VOUCHER_PACKAGE_MISSING',
  PACKAGE_FEASIBILITY: 'MANUAL_ENTRY_VOUCHER_PACKAGE_FEASIBILITY',
  ITEMS_MISMATCH: 'MANUAL_ENTRY_VOUCHER_ITEMS_MISMATCH',
  CHANNEL_INVALID: 'MANUAL_ENTRY_VOUCHER_CHANNEL_INVALID',
  FIELD_OVERRIDE_NOT_ALLOWED: 'MANUAL_ENTRY_VOUCHER_FIELD_OVERRIDE_NOT_ALLOWED',
  QUOTE_VERSION_REQUIRED: 'MANUAL_ENTRY_VOUCHER_QUOTE_VERSION_REQUIRED',
  QUOTE_VERSION_INVALID: 'MANUAL_ENTRY_VOUCHER_QUOTE_VERSION_INVALID',
  REDEMPTION_UNAVAILABLE: 'MANUAL_ENTRY_VOUCHER_REDEMPTION_UNAVAILABLE',
  STATUS_UNAVAILABLE: 'MANUAL_ENTRY_VOUCHER_STATUS_UNAVAILABLE',
  CODE_FORMAT_INVALID: 'MANUAL_ENTRY_VOUCHER_CODE_FORMAT_INVALID',
} as const;

export type ManualEntryVoucherErrorCode =
  (typeof MANUAL_ENTRY_VOUCHER_ERROR_CODE)[keyof typeof MANUAL_ENTRY_VOUCHER_ERROR_CODE];

/** 构造业务异常载荷：全局过滤器会透传 code 与 message */
export const manualEntryVoucherError = (
  code: ManualEntryVoucherErrorCode,
  message: string,
): { code: ManualEntryVoucherErrorCode; message: string } => ({
  code,
  message,
});

/** 组装 400 业务异常 */
export const badVoucherRequest = (
  code: ManualEntryVoucherErrorCode,
  message: string,
): BadRequestException =>
  new BadRequestException(manualEntryVoucherError(code, message));

/** 组装 404 业务异常（券不存在） */
export const voucherNotFound = (message: string): NotFoundException =>
  new NotFoundException(
    manualEntryVoucherError(MANUAL_ENTRY_VOUCHER_ERROR_CODE.NOT_FOUND, message),
  );
