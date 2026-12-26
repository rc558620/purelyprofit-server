import { Injectable, NotFoundException } from '@nestjs/common';
import type { AuthenticatedUser } from '../../purely-profit/auth/strategies/jwt.strategy';
import { PrismaService } from '../../prisma/prisma.service';
import { CacheInvalidatorService } from '../../redis/invalidator';
import { PulseMembershipAccessService } from './membership-access.service';
import { PulseMembershipAdminMemberReadService } from './membership-admin-member-read.service';
import type {
  PulseAdminMembershipProfileRecord,
  PulseAdminPartnerRecord,
} from './membership.types';

@Injectable()
export class PulseMembershipAdminMutationStateService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cacheInvalidatorService: CacheInvalidatorService,
    private readonly accessService: PulseMembershipAccessService,
    private readonly memberReadService: PulseMembershipAdminMemberReadService,
  ) {}

  async assertAdminMemberMutationAccess(
    user: AuthenticatedUser,
    memberId: number,
  ): Promise<void> {
    await this.accessService.assertAdminMemberMutationAccess(user, memberId);
  }

  invalidatePulseDashboardHome(): Promise<void> {
    return this.cacheInvalidatorService.invalidatePulseDashboardHome();
  }

  /** 会员管理列表缓存失效（不含踢下线，供改价等轻量变更复用）。 */
  invalidatePulseMembershipAdminMemberList(): Promise<void> {
    return this.cacheInvalidatorService.invalidatePulseMembershipAdminMemberList();
  }

  /** 单个会员详情缓存失效（不踢下线，供改价等轻量变更复用）。 */
  invalidateAdminMemberDetail(memberId: number): Promise<void> {
    return this.memberReadService.invalidateAdminMemberDetail(memberId);
  }

  async invalidateAdminMemberDerived(memberId: number): Promise<void> {
    await Promise.all([
      this.memberReadService.invalidateAdminMemberDetail(memberId),
      this.cacheInvalidatorService.invalidatePulseDashboardHome(),
      this.cacheInvalidatorService.invalidatePulseDashboardOverview(memberId),
      this.cacheInvalidatorService.invalidatePulseDashboardRevenueDetail(),
      this.cacheInvalidatorService.invalidatePulseGrowthEarnings(memberId),
      this.cacheInvalidatorService.invalidatePulseGrowthAdminQueries(),
      this.cacheInvalidatorService.invalidatePulseMembershipAdminMemberList(),
      this.cacheInvalidatorService.invalidatePulseSessionNotification(memberId),
      this.cacheInvalidatorService.invalidatePulseSessionBootstrap(memberId),
      this.cacheInvalidatorService.invalidatePulseOnboardingStatus(memberId),
      // 商家端会员中心 / 档案读缓存与降级态缓存必须一并失效，
      // 否则管理员改档后最多 120s 仍展示旧档位、降级限制仍按旧状态生效
      this.cacheInvalidatorService.invalidatePlatformMembershipDerived(
        memberId,
      ),
      this.cacheInvalidatorService.invalidateMembershipDerived(memberId),
      this.accessService.kickAllStoreUsers(memberId),
    ]);
  }

  async loadAdminMemberStateOrThrow(storeId: number): Promise<{
    profile: PulseAdminMembershipProfileRecord;
    partner: PulseAdminPartnerRecord;
  }> {
    const [store, profile, partner] = await Promise.all([
      this.prisma.store.findUnique({
        where: { id: storeId },
        select: { id: true },
      }),
      this.memberReadService.findMembershipProfileByStoreId(storeId),
      this.prisma.storePartner.findFirst({
        where: { storeId, deletedAt: null, status: 'approved' },
        select: {
          id: true,
          status: true,
          beanBalance: true,
          totalEarnedBeans: true,
          totalWithdrawnBeans: true,
        },
        orderBy: [{ reviewedAt: 'desc' }, { joinedAt: 'desc' }, { id: 'desc' }],
      }),
    ]);

    if (!store) {
      throw new NotFoundException('会员不存在');
    }

    return {
      profile: profile ?? {
        currentPlanId: null,
        previousPlanId: null,
        startsAt: null,
        expiresAt: null,
        totalPoints: 0,
        availablePoints: 0,
        subAccountQuota: 0,
        pulseSubAccountQuota: null,
      },
      partner: partner ?? {
        id: 0,
        status: 'approved',
        beanBalance: 0,
        totalEarnedBeans: 0,
        totalWithdrawnBeans: 0,
      },
    };
  }
}
