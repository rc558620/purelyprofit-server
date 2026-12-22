// 空间套餐开台请求强校验：缺失确认参数→升级/重新读取；叠加付费/改计费/不适用空间→拒绝
import { Money } from '../../../shared/money.utils';
import type { SpacePackageOrderRecord } from './space-session-package-order.shared';
import { resolveSpacePackageOrderBilling } from './space-session-package-order.shared';
import {
  SPACE_SESSION_PACKAGE_ERROR_CODE,
  SPACE_SESSION_PACKAGE_MESSAGES,
  spaceSessionPackageBadRequest,
} from './space-session-package.errors';
import {
  buildSpacePackageOpenQuoteVersion,
  validateSpacePackageAssignments,
} from './space-session-package.shared';

/** 开台目标空间上下文（已由外层锁行） */
export interface SpacePackageOpenSpaceContext {
  id: number;
  storeId: number;
  typeId: number;
  capacity: number | null;
}

/** 开台前对套餐请求的原始标记（用于识别不可叠加/不可改计费的显式入参） */
export interface SpacePackageOpenRawFlags {
  activeCardId?: number;
  prepaidAmount?: number;
  prepaidPaymentMethod?: unknown;
  prepaidVoucherFaceAmount?: number;
  prepaidNote?: string;
  countdownMinutes?: number;
  autoCheckout?: boolean;
  hasCommissionAssignments?: boolean;
  billingMode: string;
  hourlyRate?: number;
  guestPhone?: string;
  guestCount?: number;
  openQuoteVersion?: string;
  idempotencyKey?: string;
  packageServiceAssignments?: Array<{
    lineId: number;
    technicianId: number;
    times: number;
  }>;
}

/** 校验套餐适用空间类型与容量（实际人数优先，缺省回落券单购买人数） */
export const assertSpacePackageSpaceApplicable = (params: {
  order: SpacePackageOrderRecord;
  space: SpacePackageOpenSpaceContext;
  guestCount?: number;
  orderPersonCount: number | null;
}): void => {
  const allowed = params.order.spacePackageSpaceTypes;
  if (
    allowed.length > 0 &&
    !allowed.some((type) => type.spaceTypeId === params.space.typeId)
  ) {
    throw spaceSessionPackageBadRequest(
      SPACE_SESSION_PACKAGE_ERROR_CODE.RULE_SPACE_NOT_APPLICABLE,
      SPACE_SESSION_PACKAGE_MESSAGES.SPACE_NOT_APPLICABLE,
    );
  }
  if (params.space.capacity !== null) {
    const actual = params.guestCount ?? params.orderPersonCount;
    if (
      actual !== undefined &&
      actual !== null &&
      actual > params.space.capacity
    ) {
      throw spaceSessionPackageBadRequest(
        SPACE_SESSION_PACKAGE_ERROR_CODE.RULE_CAPACITY_EXCEEDED,
        SPACE_SESSION_PACKAGE_MESSAGES.CAPACITY_EXCEEDED,
      );
    }
  }
};

/** 校验绑定券单版本与目标空间的开台凭证 */
export const assertSpacePackageQuoteVersion = (
  order: SpacePackageOrderRecord,
  spaceId: number,
  openQuoteVersion: string | undefined,
): void => {
  if (!openQuoteVersion) {
    throw spaceSessionPackageBadRequest(
      SPACE_SESSION_PACKAGE_ERROR_CODE.PARAM_UPGRADE_REQUIRED,
      SPACE_SESSION_PACKAGE_MESSAGES.UPGRADE_REQUIRED,
    );
  }
  const expected = buildSpacePackageOpenQuoteVersion({
    storeId: order.storeId,
    voucherOrderId: order.id,
    packageVersionId: order.packageVersionId,
    packageVersion: order.packageVersion,
    spaceId,
  });
  if (openQuoteVersion !== expected) {
    throw spaceSessionPackageBadRequest(
      SPACE_SESSION_PACKAGE_ERROR_CODE.RULE_OPEN_QUOTE_INVALID,
      SPACE_SESSION_PACKAGE_MESSAGES.QUOTE_INVALID,
    );
  }
};

/** 校验套餐计费锁定与叠加冲突（成员卡/手工预付/倒计时自动结账/旧手选提成） */
const assertSpacePackageBillingConflict = (
  order: SpacePackageOrderRecord,
  flags: SpacePackageOpenRawFlags,
): void => {
  const { billing } = resolveSpacePackageOrderBilling(order);
  if (
    flags.activeCardId !== undefined ||
    flags.prepaidAmount !== undefined ||
    flags.prepaidPaymentMethod !== undefined ||
    flags.prepaidVoucherFaceAmount !== undefined ||
    flags.prepaidNote !== undefined ||
    flags.countdownMinutes !== undefined ||
    flags.autoCheckout === true ||
    flags.hasCommissionAssignments === true
  ) {
    throw spaceSessionPackageBadRequest(
      SPACE_SESSION_PACKAGE_ERROR_CODE.RULE_CONFLICT_PAYMENT,
      SPACE_SESSION_PACKAGE_MESSAGES.CONFLICT_PAYMENT,
    );
  }
  if (flags.billingMode !== billing.billingMode) {
    throw spaceSessionPackageBadRequest(
      SPACE_SESSION_PACKAGE_ERROR_CODE.RULE_CONFLICT_PAYMENT,
      '空间套餐已锁定计费方式，不允许修改计费模式或费率',
    );
  }
  if (flags.hourlyRate !== undefined) {
    const providedFen = Money.fromInputYuan(flags.hourlyRate).toDbCents();
    if (
      billing.hourlyRateFen === null ||
      providedFen !== billing.hourlyRateFen
    ) {
      throw spaceSessionPackageBadRequest(
        SPACE_SESSION_PACKAGE_ERROR_CODE.RULE_CONFLICT_PAYMENT,
        '空间套餐已锁定计费方式，不允许修改计费模式或费率',
      );
    }
  }
};

/** 开台前对套餐请求的强校验入口 */
export const assertSpacePackageOpenRequest = (params: {
  order: SpacePackageOrderRecord;
  space: SpacePackageOpenSpaceContext;
  flags: SpacePackageOpenRawFlags;
}): void => {
  const { order, space, flags } = params;
  if (!flags.idempotencyKey) {
    throw spaceSessionPackageBadRequest(
      SPACE_SESSION_PACKAGE_ERROR_CODE.PARAM_UPGRADE_REQUIRED,
      SPACE_SESSION_PACKAGE_MESSAGES.MISSING_IDEMPOTENCY,
    );
  }
  if (!flags.openQuoteVersion) {
    throw spaceSessionPackageBadRequest(
      SPACE_SESSION_PACKAGE_ERROR_CODE.PARAM_UPGRADE_REQUIRED,
      SPACE_SESSION_PACKAGE_MESSAGES.UPGRADE_REQUIRED,
    );
  }
  const { lines } = resolveSpacePackageOrderBilling(order);
  assertSpacePackageBillingConflict(order, flags);

  if (flags.guestPhone && !/^[0-9+\-\s]{6,20}$/.test(flags.guestPhone)) {
    throw spaceSessionPackageBadRequest(
      SPACE_SESSION_PACKAGE_ERROR_CODE.PARAM_INVALID,
      '顾客电话格式不正确，请输入 6-20 位数字或常见联系电话格式',
    );
  }
  if (flags.guestCount !== undefined) {
    if (!Number.isInteger(flags.guestCount) || flags.guestCount <= 0) {
      throw spaceSessionPackageBadRequest(
        SPACE_SESSION_PACKAGE_ERROR_CODE.PARAM_INVALID,
        '顾客人数必须是大于 0 的整数',
      );
    }
  }
  assertSpacePackageSpaceApplicable({
    order,
    space,
    guestCount: flags.guestCount,
    orderPersonCount: order.personCount,
  });
  validateSpacePackageAssignments(lines, flags.packageServiceAssignments);
  assertSpacePackageQuoteVersion(order, space.id, flags.openQuoteVersion);
};
