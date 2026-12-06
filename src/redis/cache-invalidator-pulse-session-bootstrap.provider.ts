import { buildPulseSessionBootstrapVersionKeyByStore } from '../purely-pulse/pulse.cache-keys';
import type { CacheInvalidatorProvider } from './cache-invalidator.registry';
import type {
  PulseCacheInvalidatorInput,
  PulseCacheInvalidatorRegistry,
} from './cache-invalidator-pulse.providers';

export const pulseSessionBootstrapCacheInvalidatorProvider: CacheInvalidatorProvider<
  PulseCacheInvalidatorInput,
  Pick<PulseCacheInvalidatorRegistry, 'invalidatePulseSessionBootstrap'>
> = (input: PulseCacheInvalidatorInput) => ({
  // 门店维度：只 INCR 版本号（O(1)），读路径拼 `:ver:<n>` 后自然落到新键。
  // 失效范围仍收敛在该门店，不波及别的门店的会话缓存。
  invalidatePulseSessionBootstrap: async (storeId: number): Promise<void> => {
    await input.redisService.incr(
      buildPulseSessionBootstrapVersionKeyByStore(storeId),
    );
  },
});
