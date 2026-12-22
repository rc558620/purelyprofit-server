// 非餐饮空间套餐 C 端共用纯函数：限购份数、费用规则展示文案（不参与后端金额计算）
import { Money } from '../../shared/money.utils';
import {
  MARKETING_SPACE_PACKAGE_MAX_TOTAL_QUANTITY,
  SPACE_PACKAGE_POLICY_LABELS,
  type SpacePackagePolicyValue,
} from '../../purely-profit/marketing/marketing-space-package.constants';
import { CLUB_VOUCHER_MAX_QUANTITY } from '../voucher-orders/club-voucher-orders.constants';

/** 一期每单限购 1 份的空间规则：免空间费 / 含 N 分钟 */
const SPACE_PACKAGE_SINGLE_PACK_POLICIES: ReadonlySet<SpacePackagePolicyValue> =
  new Set<SpacePackagePolicyValue>(['waived', 'included_minutes']);

export interface SpacePackageQuantityRuleInput {
  spacePolicy: SpacePackagePolicyValue;
  lines: ReadonlyArray<{ quantityPerPack: number }>;
}

/** 单笔订单最大可购买份数：规则限购、单行展开总量上限与单次购买上限取最小值 */
export const resolveSpacePackageMaxPurchaseQuantity = (
  input: SpacePackageQuantityRuleInput,
): number => {
  const policyLimit = SPACE_PACKAGE_SINGLE_PACK_POLICIES.has(input.spacePolicy)
    ? 1
    : CLUB_VOUCHER_MAX_QUANTITY;
  const maxQuantityPerPack = input.lines.reduce(
    (max, line) => Math.max(max, line.quantityPerPack),
    1,
  );
  const expandedTotalLimit = Math.floor(
    MARKETING_SPACE_PACKAGE_MAX_TOTAL_QUANTITY / maxQuantityPerPack,
  );
  return Math.max(
    1,
    Math.min(policyLimit, expandedTotalLimit, CLUB_VOUCHER_MAX_QUANTITY),
  );
};

export interface SpacePackageFeeRuleInput {
  spacePolicy: SpacePackagePolicyValue;
  includedMinutes?: number | null;
  hourlyRateFen?: number | null;
}

const formatYuan = (fen: number): string =>
  Money.fromDbCents(fen).toFixedOutputYuan();

/** 空间规则展示文案（含金额时按分转元展示） */
export const buildSpacePackageFeeDescription = (
  input: SpacePackageFeeRuleInput,
): string => {
  switch (input.spacePolicy) {
    case 'no_fee':
      return '到店使用套餐不收取空间费';
    case 'waived':
      return '本次开台至结账免空间费';
    case 'included_minutes':
      return `本次开台含 ${input.includedMinutes ?? 0} 分钟，超出部分按 ¥${formatYuan(
        input.hourlyRateFen ?? 0,
      )}/小时计费`;
    case 'separately_timed':
      return `空间费按 ¥${formatYuan(input.hourlyRateFen ?? 0)}/小时全程计费`;
  }
};

/** 空间规则中文标签 */
export const resolveSpacePackagePolicyLabel = (
  policy: SpacePackagePolicyValue,
): string => SPACE_PACKAGE_POLICY_LABELS[policy];
