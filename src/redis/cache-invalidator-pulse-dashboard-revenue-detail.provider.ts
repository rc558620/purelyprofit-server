import { buildPulseDashboardRevenueDetailVersionKey } from '../purely-pulse/pulse.cache-keys';
import type { CacheInvalidatorProvider } from './cache-invalidator.registry';
import type {
  PulseCacheInvalidatorInput,
  PulseCacheInvalidatorRegistry,
} from './cache-invalidator-pulse.providers';

export const pulseDashboardRevenueDetailCacheInvalidatorProvider: CacheInvalidatorProvider<
  PulseCacheInvalidatorInput,
  Pick<PulseCacheInvalidatorRegistry, 'invalidatePulseDashboardRevenueDetail'>
> = (input: PulseCacheInvalidatorInput) => ({
  // 只递增版本号（O(1)），不再扫描整个 keyspace；旧版本键随 TTL 自然过期。
  invalidatePulseDashboardRevenueDetail: async (): Promise<void> => {
    await input.redisService.incr(buildPulseDashboardRevenueDetailVersionKey());
  },
});
