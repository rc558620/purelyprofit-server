import type { PulseMemberListItemDto } from './dto/pulse-membership-admin-members.response.dto';
import { formatAdminMemberFenDisplay } from './membership-admin-money.utils';
import {
  resolveMembershipExpiry,
  resolveMembershipLevel,
} from '../../purely-profit/member/platform-membership/membership-expiry.utils';
import { normalizeSubAccountQuota } from '../../purely-profit/member/platform-membership/platform-membership-access.shared';
import {
  resolveAdminMemberStatus,
  resolveMemberOnline,
} from './membership-admin-member-presence.utils';
import {
  resolveAdminMemberDisplayName,
  resolveAdminMemberPhone,
  toPulseMemberLevel,
} from './membership-admin-query.helper';
import type {
  PulseAdminMemberOrderSummary,
  PulseAdminMembershipProfileRecord,
  PulseAdminPartnerRecord,
  PulseAdminStoreRecord,
} from './membership.types';

/**
 * 会员列表项：装配结构 → DTO。
 *
 * 详情见 `membership-admin-member-detail.builder`，
 * 积分 / 纯利豆流水见 `membership-admin-member-logs.builder`。
 */

interface BuildPulseAdminMemberListItemInput {
  store: PulseAdminStoreRecord & { deletedAt?: Date | null };
  profile: PulseAdminMembershipProfileRecord | null;
  orderSummary: PulseAdminMemberOrderSummary | undefined;
  partner: PulseAdminPartnerRecord | null;
  banReason: string | null;
  /** 续费价是否被调整过（曾经调过即 true，由调用方按审计 + 当前覆盖价判定） */
  renewalPriceAdjusted: boolean;
}

export function buildPulseAdminMemberListItem(
  input: BuildPulseAdminMemberListItemInput,
): PulseMemberListItemDto {
  const {
    store,
    profile,
    orderSummary,
    partner,
    banReason,
    renewalPriceAdjusted,
  } = input;
  const ownerName = resolveAdminMemberDisplayName(store);
  const phone = resolveAdminMemberPhone(store);
  const currentPlanId = profile?.currentPlanId ?? null;
  const totalRecharged = orderSummary?.totalRecharged ?? 0;
  // 到期时间按唯一真相源推导（覆盖缺 expiresAt 的历史 AGES 档案）
  const membershipExpiry = profile
    ? (resolveMembershipExpiry({
        currentPlanId: profile.currentPlanId ?? null,
        startsAt: profile.startsAt ?? null,
        expiresAt: profile.expiresAt ?? null,
      }).expiresAt?.getTime() ?? null)
    : null;
  // 子账号资格与配额按实时档位口径，与详情页权益快照一致（到期后不再算可配置）
  const runtimeLevel = profile
    ? resolveMembershipLevel({
        currentPlanId: profile.currentPlanId ?? null,
        startsAt: profile.startsAt ?? null,
        expiresAt: profile.expiresAt ?? null,
      })
    : 'free';
  const subAccountEligible =
    runtimeLevel === 'yearly' || runtimeLevel === 'lifetime';
  const subAccountQuota = normalizeSubAccountQuota(
    profile?.pulseSubAccountQuota ?? 0,
    subAccountEligible,
  );

  return {
    id: String(store.id),
    name: ownerName,
    phone,
    avatarChar: ownerName.slice(0, 1) || '会',
    avatarColorIdx: store.id % 6,
    avatarUrl: store.owner.avatar ?? '',
    status: resolveAdminMemberStatus(store, banReason, profile),
    level: toPulseMemberLevel(currentPlanId, profile?.expiresAt ?? null),
    availablePoints: profile?.availablePoints ?? 0,
    beanBalance: partner?.beanBalance ?? 0,
    isPartner: partner?.status === 'approved',
    totalRecharged,
    totalRechargedDisplay: formatAdminMemberFenDisplay(totalRecharged),
    registeredAt: store.createdAt.getTime(),
    lastActiveAt:
      store.owner.lastActiveAt?.getTime() ??
      orderSummary?.lastPaidAt ??
      store.updatedAt.getTime(),
    isOnline: resolveMemberOnline(store.owner.lastActiveAt),
    subAccountEligible,
    subAccountQuota,
    subAccountCapabilityEnabled: subAccountQuota > 0,
    membershipExpiry,
    renewalPriceAdjusted,
  } satisfies PulseMemberListItemDto;
}
