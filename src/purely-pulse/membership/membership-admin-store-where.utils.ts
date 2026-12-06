import type { Prisma } from '@prisma/client';
import type { GetPulseAdminMembersQueryDto } from './dto/pulse-membership-admin-members.query.request.dto';

/**
 * 会员等级筛选条件（会员列表与会员记录管理共用）。
 *
 * 等级是「会员当前等级」：查年卡会员的记录 = 查现在还是年卡的门店，
 * 而不是查当年买过年卡的门店。
 */
export function buildAdminMemberLevelStoreWhere(
  query: Pick<GetPulseAdminMembersQueryDto, 'level'>,
): Prisma.StoreWhereInput | null {
  switch (query.level) {
    case 'free':
      return {
        OR: [
          { membershipProfile: { is: null } },
          { membershipProfile: { is: { currentPlanId: null } } },
        ],
      };
    case 'monthly':
      return {
        membershipProfile: { is: { currentPlanId: 'monthly' } },
      };
    case 'quarterly':
      return {
        membershipProfile: { is: { currentPlanId: 'quarterly' } },
      };
    case 'annual':
      return {
        membershipProfile: {
          is: {
            currentPlanId: 'yearly',
            expiresAt: { not: null },
          },
        },
      };
    case 'lifetime':
      return {
        OR: [
          { membershipProfile: { is: { currentPlanId: 'lifetime' } } },
          {
            membershipProfile: {
              is: {
                currentPlanId: 'yearly',
                expiresAt: null,
              },
            },
          },
        ],
      };
    default:
      return null;
  }
}
