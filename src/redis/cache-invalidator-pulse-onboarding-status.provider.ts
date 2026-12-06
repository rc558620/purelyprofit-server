import { buildPulseOnboardingStatusVersionKeyByStore } from '../purely-pulse/pulse.cache-keys';
import type { CacheInvalidatorProvider } from './cache-invalidator.registry';
import type {
  PulseCacheInvalidatorInput,
  PulseCacheInvalidatorRegistry,
} from './cache-invalidator-pulse.providers';

export const pulseOnboardingStatusCacheInvalidatorProvider: CacheInvalidatorProvider<
  PulseCacheInvalidatorInput,
  Pick<PulseCacheInvalidatorRegistry, 'invalidatePulseOnboardingStatus'>
> = (input: PulseCacheInvalidatorInput) => ({
  // 门店维度：只 INCR 版本号（O(1)），失效范围不变。
  invalidatePulseOnboardingStatus: async (storeId: number): Promise<void> => {
    await input.redisService.incr(
      buildPulseOnboardingStatusVersionKeyByStore(storeId),
    );
  },
});
