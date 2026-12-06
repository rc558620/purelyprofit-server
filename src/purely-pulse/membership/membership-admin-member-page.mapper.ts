import type {
  PulseAdminMemberOrderSummary,
  PulseAdminMembershipProfileRecord,
  PulseAdminPartnerRecord,
  PulseAdminStoreRecord,
} from './membership.types';
import type { PulseAdminMemberPageRow } from './membership-admin-member-page.types';

/**
 * 会员列表分页行 → 既有装配结构。
 *
 * 列表走 SQL 直接分页后，DTO 装配仍复用 `buildPulseAdminMemberListItem`，
 * 因此这里只做「列 → 领域记录」的还原，不改任何展示口径。
 */

/** 门店 + 主账号身份记录（列表 DTO 需要 createdAt / updatedAt）。 */
export function toAdminMemberStoreRecord(
  row: PulseAdminMemberPageRow,
): PulseAdminStoreRecord & { deletedAt?: Date | null } {
  return {
    id: row.storeId,
    name: row.storeName,
    contactPhone: row.contactPhone,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    // 范围条件已排除软删门店，这里固定为 null 以保持记录形态完整
    deletedAt: null,
    owner: {
      email: row.ownerEmail,
      name: row.ownerName,
      realName: row.ownerRealName,
      avatar: row.ownerAvatar,
      wechatPhone: row.ownerWechatPhone,
      lastActiveAt: row.ownerLastActiveAt,
    },
  };
}

/** 会员档案记录；没有档案行的门店返回 null（按免费会员展示）。 */
export function toAdminMemberProfileRecord(
  row: PulseAdminMemberPageRow,
): PulseAdminMembershipProfileRecord | null {
  if (row.profileStoreId === null) {
    return null;
  }

  return {
    currentPlanId:
      row.currentPlanId as PulseAdminMembershipProfileRecord['currentPlanId'],
    previousPlanId:
      row.previousPlanId as PulseAdminMembershipProfileRecord['previousPlanId'],
    startsAt: row.startsAt,
    expiresAt: row.expiresAt,
    totalPoints: row.totalPoints ?? 0,
    availablePoints: row.availablePoints ?? 0,
    subAccountQuota: row.subAccountQuota ?? 0,
    pulseSubAccountQuota: row.pulseSubAccountQuota,
  };
}

/** 累计充值摘要（来自物化指标，金额单位天然是分，不做二次折算）。 */
export function toAdminMemberOrderSummary(
  row: PulseAdminMemberPageRow,
): PulseAdminMemberOrderSummary {
  return {
    rechargeCount: row.rechargeCount ?? 0,
    totalRecharged: row.rechargedAmountFen ?? 0,
    lastPaidAt: row.lastRechargedAt?.getTime() ?? null,
  };
}

/** 已通过审核的合伙人；LATERAL 子查询已保证每家门店最多一条。 */
export function toAdminMemberPartnerRecord(
  row: PulseAdminMemberPageRow,
): PulseAdminPartnerRecord | null {
  if (row.partnerId === null) {
    return null;
  }

  return {
    id: row.partnerId,
    status: 'approved',
    beanBalance: row.beanBalance ?? 0,
    totalEarnedBeans: row.totalEarnedBeans ?? 0,
    totalWithdrawnBeans: row.totalWithdrawnBeans ?? 0,
  };
}
