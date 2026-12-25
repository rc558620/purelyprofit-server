import { Injectable } from '@nestjs/common';
import type { AuthenticatedUser } from '../../purely-profit/auth/strategies/jwt.strategy';
import { PrismaService } from '../../prisma/prisma.service';
import { buildCacheRefreshTaskKey } from '../../redis/keys';
import {
  buildPulseOnboardingStatusCacheKey,
  buildPulseOnboardingStatusVersionKeyByStore,
} from '../pulse.cache-keys';
import { RefreshableCacheService } from '../../redis/refreshable-cache.service';
import { PulseStoreContextService } from '../pulse-store-context.service';
import type { OnboardingStatusResponseDto } from './dto/onboarding-status.dto';
import type {
  MembershipProfileRow,
  MerchantVerificationRow,
} from './onboarding.utils';
import { isActiveMembership } from './onboarding.utils';
import { ensureMembershipPlanDurationsFresh } from '../../purely-profit/member/platform-membership/membership-expiry.utils';

const PULSE_ONBOARDING_STATUS_CACHE_TTL_SECONDS = 20;
const PULSE_ONBOARDING_STATUS_REFRESH_AFTER_MS = 8_000;

@Injectable()
export class OnboardingStatusService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly refreshableCache: RefreshableCacheService,
    private readonly pulseStoreContextService: PulseStoreContextService,
  ) {}

  async getStatus(
    user: AuthenticatedUser,
  ): Promise<OnboardingStatusResponseDto> {
    const resolvedStore =
      await this.pulseStoreContextService.resolveTargetStore(user);
    const targetStore = resolvedStore.store;

    const cacheKey = buildPulseOnboardingStatusCacheKey(
      user.id,
      user.pulseMode ?? 'normal',
      targetStore?.id ?? null,
    );

    return this.refreshableCache.getOrLoadRefreshableJson({
      cacheKey,
      taskKey: buildCacheRefreshTaskKey(cacheKey),
      // 门店侧写操作（会籍 / 实名 / 合伙人）只 INCR 该门店版本号即可失效整族缓存
      versionKey: targetStore
        ? buildPulseOnboardingStatusVersionKeyByStore(targetStore.id)
        : undefined,
      ttlSeconds: PULSE_ONBOARDING_STATUS_CACHE_TTL_SECONDS,
      refreshAfterMs: PULSE_ONBOARDING_STATUS_REFRESH_AFTER_MS,
      loadValue: async () => {
        const [merchantVerification, membership] = await Promise.all([
          targetStore
            ? this.findMerchantVerification(targetStore.ownerId)
            : Promise.resolve(null),
          targetStore
            ? this.findMembershipProfile(targetStore.id)
            : Promise.resolve(null),
        ]);

        const hasSelectedStore = targetStore !== null;
        const hasVerifiedRealName = Boolean(
          merchantVerification?.realName && merchantVerification.idNumber,
        );
        const hasMembership = isActiveMembership(membership);
        const isReady =
          hasVerifiedRealName && hasSelectedStore && hasMembership;

        return {
          isCompleted: isReady,
          steps: {
            hasRegistered: true,
            hasVerifiedRealName,
            hasCreatedStore: hasSelectedStore,
            hasMembership,
          },
          targetStatus: {
            isReady,
            storeSelected: hasSelectedStore,
            merchantVerified: hasVerifiedRealName,
            membershipActive: hasMembership,
            storeId: targetStore?.id ?? null,
            storeName: targetStore?.name ?? null,
          },
          storeId: targetStore?.id ?? null,
          storeName: targetStore?.name ?? null,
        } satisfies OnboardingStatusResponseDto;
      },
    });
  }

  private async findMerchantVerification(
    userId: number,
  ): Promise<MerchantVerificationRow | null> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { realName: true, idNumber: true },
    });

    return user ?? null;
  }

  private async findMembershipProfile(
    storeId: number,
  ): Promise<MembershipProfileRow | null> {
    await ensureMembershipPlanDurationsFresh(this.prisma);
    const profile = await this.prisma.storeMembershipProfile.findUnique({
      where: { storeId },
      select: { currentPlanId: true, startsAt: true, expiresAt: true },
    });

    return profile ?? null;
  }
}
