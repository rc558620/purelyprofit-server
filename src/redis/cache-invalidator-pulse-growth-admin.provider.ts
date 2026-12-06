import { buildPulseGrowthAdminVersionKey } from '../purely-pulse/pulse.cache-keys';
import type { CacheInvalidatorProvider } from './cache-invalidator.registry';
import type {
  PulseCacheInvalidatorInput,
  PulseCacheInvalidatorRegistry,
} from './cache-invalidator-pulse.providers';

export const pulseGrowthAdminCacheInvalidatorProvider: CacheInvalidatorProvider<
  PulseCacheInvalidatorInput,
  Pick<PulseCacheInvalidatorRegistry, 'invalidatePulseGrowthAdminQueries'>
> = (input: PulseCacheInvalidatorInput) => ({
  // 版本号 INCR 覆盖推广详情 / 申请列表 / 打款列表三个查询族，O(1)。
  invalidatePulseGrowthAdminQueries: async (): Promise<void> => {
    await input.redisService.incr(buildPulseGrowthAdminVersionKey());
  },
});
