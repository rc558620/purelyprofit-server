import { buildPulseDashboardOverviewVersionKey } from '../purely-pulse/pulse.cache-keys';
import type { CacheInvalidatorProvider } from './cache-invalidator.registry';
import type {
  PulseCacheInvalidatorInput,
  PulseCacheInvalidatorRegistry,
} from './cache-invalidator-pulse.providers';

export const pulseDashboardOverviewCacheInvalidatorProvider: CacheInvalidatorProvider<
  PulseCacheInvalidatorInput,
  Pick<PulseCacheInvalidatorRegistry, 'invalidatePulseDashboardOverview'>
> = (input: PulseCacheInvalidatorInput) => ({
  // 总览 + 门店排行共用门店维度版本号：写路径只 INCR（O(1)），
  // 失效范围与原两条 pattern 一致，不波及别的门店。
  invalidatePulseDashboardOverview: async (storeId: number): Promise<void> => {
    await input.redisService.incr(
      buildPulseDashboardOverviewVersionKey(storeId),
    );
  },
});
