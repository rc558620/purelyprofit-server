import { toCacheSegment } from '../redis/cache-keys.shared';

/**
 * 会话启动 / 引导状态共用的作用域查询。
 *
 * 同一用户在不同模式（开发者 / 商家）与不同目标门店下看到的数据不同，
 * 三段必须一起进键，缺一段就会跨模式、跨门店命中错误快照。
 */
type PulseSessionScopeCacheQuery = {
  userId: number;
  mode: string;
  targetStoreId: number | null;
};

export function buildPulseSessionNotificationCacheKey(storeId: number): string {
  return `pulse:session:notifications:store:${storeId}`;
}

export function buildPulseSessionBootstrapCacheKey(
  userId: number,
  mode: string,
  targetStoreId: number | null,
): string {
  return buildPulseSessionBootstrapCacheKeyFromQuery({
    userId,
    mode,
    targetStoreId,
  });
}

export function buildPulseSessionBootstrapCacheKeyFromQuery(
  query: PulseSessionScopeCacheQuery,
): string {
  return [
    'pulse:session:bootstrap',
    `user:${query.userId}`,
    `mode:${toCacheSegment(query.mode)}`,
    `store:${toCacheSegment(query.targetStoreId ?? 'none')}`,
  ].join(':');
}

export function buildPulseSessionBootstrapPatternByStore(
  storeId: number,
): string {
  // store 段位于 key 末尾，可直接按目标门店收敛，避免每次失效遍历整个 keyspace。
  // 未选择门店的用户 key 为 store:none，不随门店写操作失效（其数据与门店无关）。
  return `pulse:session:bootstrap:user:*:mode:*:store:${storeId}`;
}

/**
 * 会话启动缓存的**门店维度**版本键。
 *
 * 门店侧写操作（会籍变更、合伙人审批）会改变 bootstrap 里的会籍快照；
 * 用版本键把「按门店失效」从 keyspace 遍历降为一次 INCR，且失效范围仍收敛在
 * 该门店（全局版本号会连带失效所有门店，属于扩大失效面）。
 *
 * 用户维度失效（换店 / 改资料）仍走 `...ByUser` 的模式删除：
 * 一个缓存项只能挂一个版本键，而这两条失效维度互不包含。
 */
export function buildPulseSessionBootstrapVersionKeyByStore(
  storeId: number,
): string {
  return `pulse:session:bootstrap:ver:store:${storeId}`;
}

export function buildPulseSessionBootstrapPatternByUser(
  userId: number,
): string {
  return `pulse:session:bootstrap:user:${userId}:mode:*:store:*`;
}

export function buildPulseOnboardingStatusCacheKey(
  userId: number,
  mode: string,
  targetStoreId: number | null,
): string {
  return buildPulseOnboardingStatusCacheKeyFromQuery({
    userId,
    mode,
    targetStoreId,
  });
}

export function buildPulseOnboardingStatusCacheKeyFromQuery(
  query: PulseSessionScopeCacheQuery,
): string {
  return [
    'pulse:onboarding:status',
    `user:${query.userId}`,
    `mode:${toCacheSegment(query.mode)}`,
    `store:${toCacheSegment(query.targetStoreId ?? 'none')}`,
  ].join(':');
}

export function buildPulseOnboardingStatusPatternByStore(
  storeId: number,
): string {
  // 与 session bootstrap 同构：按目标门店收敛，未选门店（store:none）不在此列。
  return `pulse:onboarding:status:user:*:mode:*:store:${storeId}`;
}

export function buildPulseOnboardingStatusPatternByUser(
  userId: number,
): string {
  return `pulse:onboarding:status:user:${userId}:mode:*:store:*`;
}

/** 引导状态缓存的**门店维度**版本键（语义同 session bootstrap 版本键）。 */
export function buildPulseOnboardingStatusVersionKeyByStore(
  storeId: number,
): string {
  return `pulse:onboarding:status:ver:store:${storeId}`;
}
