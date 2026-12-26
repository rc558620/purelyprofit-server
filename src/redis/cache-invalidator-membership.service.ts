import { Injectable } from '@nestjs/common';
import {
  buildPulseMembershipAdminMemberDetailCacheKey,
  PULSE_DEV_STORE_IDS_CACHE_KEY,
} from '../purely-pulse/pulse.cache-keys';
import {
  createMembershipCacheInvalidatorRegistry,
  type MembershipCacheInvalidatorRegistry,
} from './cache-invalidator-membership.providers';
import { CacheInvalidatorPulseService } from './cache-invalidator-pulse.service';
import { RedisService } from './redis.service';

@Injectable()
export class CacheInvalidatorMembershipService {
  private readonly registry: MembershipCacheInvalidatorRegistry;

  constructor(
    private readonly redisService: RedisService,
    private readonly pulseInvalidator: CacheInvalidatorPulseService,
  ) {
    this.registry = createMembershipCacheInvalidatorRegistry({
      redisService: this.redisService,
    });
  }

  async invalidateMembersDerived(storeId: number): Promise<void> {
    await this.registry.invalidateMembersDerived(storeId);
  }

  async invalidateWithdrawalsDerived(storeId: number): Promise<void> {
    await this.registry.invalidateWithdrawalsDerived(storeId);
  }

  async invalidatePlatformMembershipDerived(storeId: number): Promise<void> {
    await this.registry.invalidatePlatformMembershipDerived(storeId);
  }

  async invalidateMembershipDerived(storeId: number): Promise<void> {
    await Promise.all([
      this.registry.invalidatePlatformMembershipDerived(storeId),
      this.registry.invalidateWithdrawalsDerived(storeId),
      this.pulseInvalidator.invalidatePulseDashboardHome(),
      this.pulseInvalidator.invalidatePulseDashboardRevenueDetail(),
      this.pulseInvalidator.invalidatePulseGrowthEarnings(storeId),
      this.pulseInvalidator.invalidatePulseGrowthAdminQueries(),
      // 商家端购买/续费生效会改变会员档期、累计充值与子账号快照，同步失效 Pulse 管理端列表与详情缓存
      this.pulseInvalidator.invalidatePulseMembershipAdminMemberList(),
      this.redisService.del(
        buildPulseMembershipAdminMemberDetailCacheKey(storeId),
      ),
      this.pulseInvalidator.invalidatePulseSessionNotification(storeId),
      this.pulseInvalidator.invalidatePulseSessionBootstrap(storeId),
      this.pulseInvalidator.invalidatePulseOnboardingStatus(storeId),
      // 开发者全量门店 ID 缓存：门店创建 / 注销 / 会籍变更后主动清除，
      // 避免新门店 30s 内不出现在列表、已注销门店 30s 内仍可见。
      this.redisService.del(PULSE_DEV_STORE_IDS_CACHE_KEY),
    ]);
  }
}
