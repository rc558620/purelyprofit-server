import { ForbiddenException } from '@nestjs/common';
import { MEMBERSHIP_EXPIRED_ERROR_CODE } from './membership-downgrade.messages';
import type { MembershipRuntimeLevel } from './platform-membership-access.shared';

/** 子账号能力仅年度 / 永久会员可用 */
export function isSubAccountEligibleLevel(
  level: MembershipRuntimeLevel | null | undefined,
): boolean {
  return level === 'yearly' || level === 'lifetime';
}

/** 子账号因主账号会员到期被拒绝时的提示文案 */
export const SUB_ACCOUNT_MEMBERSHIP_EXPIRED_MESSAGE =
  '门店会员已到期，子账号暂时无法登录，请联系主账号续费后再试';

/** 门店当前会员等级不支持子账号时的提示 */
export const SUB_ACCOUNT_PLAN_INELIGIBLE_MESSAGE =
  '当前门店会员等级不支持子账号，请联系主账号升级为年度或永久会员后再试';

export const SUB_ACCOUNT_PLAN_INELIGIBLE_ERROR_CODE =
  'SUB_ACCOUNT_PLAN_INELIGIBLE';

export interface SubAccountMembershipState {
  isExpired: boolean;
  level: MembershipRuntimeLevel;
}

/** 构造子账号登录 / 会话被拦截的异常：到期与档位不支持使用不同业务码 */
export function buildSubAccountBlockedException(
  state: SubAccountMembershipState,
): ForbiddenException {
  if (state.isExpired) {
    return new ForbiddenException({
      statusCode: 403,
      message: SUB_ACCOUNT_MEMBERSHIP_EXPIRED_MESSAGE,
      code: MEMBERSHIP_EXPIRED_ERROR_CODE,
    });
  }

  return new ForbiddenException({
    statusCode: 403,
    message: SUB_ACCOUNT_PLAN_INELIGIBLE_MESSAGE,
    code: SUB_ACCOUNT_PLAN_INELIGIBLE_ERROR_CODE,
  });
}
