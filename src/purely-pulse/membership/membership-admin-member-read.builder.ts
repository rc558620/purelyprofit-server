import type { MembershipPlanConfig } from '../../purely-profit/member/platform-membership/platform-membership.types';
import type {
  PulseAdminMemberDetailRawData,
  PulseAdminMemberDetailSnapshot,
  PulseAdminRenewalPriceAuditRow,
} from './membership-admin-member-read.types';
import type { PulseAdminRenewalPriceAdjustRecord } from './membership.types';

/**
 * 会员读模型的装配层：把取数层拿到的行折成 builder 直接能吃的形态。
 *
 * 全部是纯函数（不碰库、不计时），金额一律过 `Money` 折算，便于单独测。
 */

/** 把原始材料折成详情 builder 的入参（档位名 / 配置价在此补齐）。 */
export function buildAdminMemberDetailSnapshot(
  raw: PulseAdminMemberDetailRawData,
): PulseAdminMemberDetailSnapshot {
  const {
    store,
    profile,
    paidOrders,
    paidOrderTotals,
    partner,
    promoCount,
    subAccountSummary,
    lockedPrices,
    planCatalog,
    renewalPriceAuditRows,
    renewalPriceAuditCount,
    subAccountQuotaAudits,
    subAccountQuotaAuditCount,
    banReason,
  } = raw;

  return {
    store,
    profile,
    paidOrders,
    paidOrderTotals,
    partner,
    promoCount,
    subAccountSummary,
    lockedPrices,
    renewalPriceAdjustments: buildRenewalPriceAdjustments(
      renewalPriceAuditRows,
      planCatalog,
    ),
    renewalPriceAdjustCount: renewalPriceAuditCount,
    subAccountQuotaAudits,
    subAccountQuotaAuditCount,
    planPrices: buildPlanPriceByPlanId(planCatalog),
    banReason,
  };
}

/**
 * 调整续费价审计 → 详情行：补上档位展示名。
 *
 * 审计行只存 planId，目录里查不到（档位已下架）时回落成 planId，至少不丢这条痕。
 */
export function buildRenewalPriceAdjustments(
  rows: PulseAdminRenewalPriceAuditRow[],
  planCatalog: MembershipPlanConfig[],
): PulseAdminRenewalPriceAdjustRecord[] {
  const planNameById = buildPlanNameByPlanId(planCatalog);

  return rows.map((row) => ({
    id: row.id,
    planId: row.planId,
    planName: planNameById.get(row.planId) ?? row.planId,
    oldPrice: row.oldPrice,
    newPrice: row.newPrice,
    operatorName: row.operatorName,
    createdAt: row.createdAt,
  }));
}

export function buildPlanNameByPlanId(
  planCatalog: MembershipPlanConfig[],
): Map<string, string> {
  return new Map(planCatalog.map((plan) => [plan.id, plan.name]));
}

/** 各档位当前配置价（分）：折算「配置价 + 子账号加价 = 续费价」用。 */
export function buildPlanPriceByPlanId(
  planCatalog: MembershipPlanConfig[],
): Map<string, number> {
  return new Map(planCatalog.map((plan) => [plan.id, plan.price]));
}
