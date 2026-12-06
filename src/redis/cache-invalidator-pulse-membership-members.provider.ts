import { buildPulseMembershipAdminMemberListVersionKey } from '../purely-pulse/pulse.cache-keys';
import type { CacheInvalidatorProvider } from './cache-invalidator.registry';
import type {
  PulseCacheInvalidatorInput,
  PulseCacheInvalidatorRegistry,
} from './cache-invalidator-pulse.providers';

export const pulseMembershipAdminMemberListCacheInvalidatorProvider: CacheInvalidatorProvider<
  PulseCacheInvalidatorInput,
  Pick<
    PulseCacheInvalidatorRegistry,
    'invalidatePulseMembershipAdminMemberList'
  >
> = (input: PulseCacheInvalidatorInput) => ({
  // 会员列表缓存是「全量快照 × 多筛选组合」，模式删除会随 keyspace 线性变慢；
  // 改为版本号后写路径恒定 O(1)，读路径多一次 GET。
  invalidatePulseMembershipAdminMemberList: async (): Promise<void> => {
    await input.redisService.incr(
      buildPulseMembershipAdminMemberListVersionKey(),
    );
  },
});
