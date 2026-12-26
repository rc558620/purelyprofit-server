import type { PlatformMembershipProfileResponseDto } from './dto/platform-membership-response.dto';
import {
  isLegacyLifetimeProfile,
  isMembershipDowngraded,
  isMembershipProfileActive,
  resolveMembershipExpiry,
} from './membership-expiry.utils';
import { LIFETIME_PLAN_DISPLAY_NAME } from './platform-membership.constants';
import { buildMembershipCapabilitiesSnapshot } from './platform-membership-access.shared';
import type {
  StoreMembershipProfileRecord,
  StorePartnerRecord,
} from './platform-membership.types';

type ApprovedPartnerLike = Pick<
  StorePartnerRecord,
  | 'id'
  | 'name'
  | 'phone'
  | 'joinedAt'
  | 'beanBalance'
  | 'totalEarnedBeans'
  | 'totalWithdrawnBeans'
> & {
  status: string;
  store?: { owner: { avatar: string | null } } | null;
};

export function buildProfileResponse(
  profile: StoreMembershipProfileRecord,
  partner: StorePartnerRecord | null,
  inviteCode: string | null = null,
): PlatformMembershipProfileResponseDto {
  const approved = buildApprovedPartnerResponse(partner);

  return {
    memberInfo: buildMembershipInfo(profile, inviteCode),
    approvedPartner: approved,
    approvedPartners: approved ? [approved] : [],
  };
}

export function buildMembershipInfo(
  profile: StoreMembershipProfileRecord,
  inviteCode: string | null = null,
): PlatformMembershipProfileResponseDto['memberInfo'] {
  const expiredAt =
    resolveMembershipExpiry(profile).expiresAt?.getTime() ?? null;
  const isLegacyLifetimeMembership = isLegacyLifetimeProfile(profile);
  const isActive = isMembershipProfileActive(profile);

  return {
    isActive,
    isExpired: isMembershipDowngraded(profile),
    planId: isActive ? profile.currentPlanId : null,
    // 历史 AGES 档展示名统一为「AGES会员」
    ...(isLegacyLifetimeMembership
      ? { displayPlanName: LIFETIME_PLAN_DISPLAY_NAME }
      : {}),
    expiredAt,
    inviteCode,
    totalPoints: profile.totalPoints,
    availablePoints: profile.availablePoints,
    // 过期/未开通时统一按 free 档下发，前端据此渲染降级态与配额提示
    capabilities: buildMembershipCapabilitiesSnapshot(profile),
  };
}

export function buildApprovedPartnerResponse(
  partner: ApprovedPartnerLike | null,
): PlatformMembershipProfileResponseDto['approvedPartner'] {
  if (!partner || partner.status !== 'approved') {
    return null;
  }

  return {
    id: String(partner.id),
    name: partner.name ?? '',
    phone: partner.phone ?? '',
    ...(partner.store?.owner?.avatar
      ? { avatarUrl: partner.store.owner.avatar }
      : {}),
    ...(partner.joinedAt ? { joinedAt: partner.joinedAt.getTime() } : {}),
    beanBalance: partner.beanBalance,
    totalEarnedBeans: partner.totalEarnedBeans,
    totalWithdrawnBeans: partner.totalWithdrawnBeans,
  };
}
