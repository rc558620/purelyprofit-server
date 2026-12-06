import { buildPulseGrowthEarningsVersionKey } from '../purely-pulse/pulse.cache-keys';
import type { CacheInvalidatorProvider } from './cache-invalidator.registry';
import type {
  PulseCacheInvalidatorInput,
  PulseCacheInvalidatorRegistry,
} from './cache-invalidator-pulse.providers';

export const pulseGrowthEarningsCacheInvalidatorProvider: CacheInvalidatorProvider<
  PulseCacheInvalidatorInput,
  Pick<PulseCacheInvalidatorRegistry, 'invalidatePulseGrowthEarnings'>
> = (input: PulseCacheInvalidatorInput) => ({
  // 概览 + 按类型分的流水缓存共用同一个门店维度版本号：写路径只 INCR（O(1)），
  // 不再按两条 pattern 遍历 keyspace；旧版本键随 TTL 自然过期。
  invalidatePulseGrowthEarnings: async (storeId: number): Promise<void> => {
    await input.redisService.incr(buildPulseGrowthEarningsVersionKey(storeId));
  },
});
