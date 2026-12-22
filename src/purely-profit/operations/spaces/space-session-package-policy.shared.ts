// 空间套餐计费锁定：规则四值 → 开台计费模式/费率/含时分钟（后端权威推导）
import type { SpacePackagePolicyValue } from '../../marketing/marketing-space-package.constants';
import { isSpacePackagePolicyValue } from '../../marketing/marketing-space-package.constants';
import {
  SPACE_SESSION_PACKAGE_ERROR_CODE,
  SPACE_SESSION_PACKAGE_MESSAGES,
  spaceSessionPackageBadRequest,
} from './space-session-package.errors';

const isPositiveInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

/** 空间套餐锁定的计费配置（由后端从冻结规则推导，不信任前端） */
export interface SpacePackageLockedBilling {
  billingMode: 'items' | 'mixed';
  hourlyRateFen: number | null;
  packageIncludedMinutes: number | null;
  countdownMinutes: null;
  countdownPriceFen: null;
  autoCheckout: false;
}

/** 套餐计费口径读取面（券单冻结列或模板版本列） */
export interface SpacePackagePolicySource {
  spacePolicy?: string | null;
  spaceIncludedMinutes?: number | null;
  spaceHourlyRateFen?: number | null;
}

const snapshotInvalid = () =>
  spaceSessionPackageBadRequest(
    SPACE_SESSION_PACKAGE_ERROR_CODE.RULE_SNAPSHOT_INVALID,
    SPACE_SESSION_PACKAGE_MESSAGES.SNAPSHOT_INVALID,
  );

/** 校验券单冻结空间规则是否可用于开台，并返回规则与锁定计费 */
export const resolveSpacePackagePolicyBilling = (
  source: SpacePackagePolicySource,
): { policy: SpacePackagePolicyValue; billing: SpacePackageLockedBilling } => {
  if (!isSpacePackagePolicyValue(source.spacePolicy)) {
    throw snapshotInvalid();
  }
  const policy = source.spacePolicy;
  const includedMinutes = source.spaceIncludedMinutes ?? null;
  const hourlyRateFen = source.spaceHourlyRateFen ?? null;
  if (policy === 'included_minutes') {
    if (!isPositiveInt(includedMinutes) || !isPositiveInt(hourlyRateFen)) {
      throw snapshotInvalid();
    }
    return {
      policy,
      billing: {
        billingMode: 'mixed',
        hourlyRateFen,
        packageIncludedMinutes: includedMinutes,
        countdownMinutes: null,
        countdownPriceFen: null,
        autoCheckout: false,
      },
    };
  }
  if (policy === 'separately_timed') {
    if (!isPositiveInt(hourlyRateFen)) {
      throw snapshotInvalid();
    }
    return {
      policy,
      billing: {
        billingMode: 'mixed',
        hourlyRateFen,
        packageIncludedMinutes: 0,
        countdownMinutes: null,
        countdownPriceFen: null,
        autoCheckout: false,
      },
    };
  }
  // no_fee / waived：空间应收为 0，开台底层固定 items，且无相关费率字段
  return {
    policy,
    billing: {
      billingMode: 'items',
      hourlyRateFen: null,
      packageIncludedMinutes: null,
      countdownMinutes: null,
      countdownPriceFen: null,
      autoCheckout: false,
    },
  };
};
