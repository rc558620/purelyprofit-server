import { toCacheSegment } from '../redis/cache-keys.shared';

type PulseRevenueDetailCacheQuery = {
  period?: string;
  date?: string;
  startDate?: string;
  endDate?: string;
  regionValues?: string;
  regionCode?: string;
  provinceCode?: string;
  cityCode?: string;
  districtCode?: string;
};

type PulseSessionBootstrapCacheQuery = {
  userId: number;
  mode: string;
  targetStoreId: number | null;
};

type PulseOnboardingStatusCacheQuery = {
  userId: number;
  mode: string;
  targetStoreId: number | null;
};

export type PulseGrowthAdminListCacheQuery = {
  mode: string;
  scope: string;
  tab?: string;
  cursor?: string;
  limit?: number;
};

/** 推广详情：查询模式 + 自定义日期 / 区间决定结果，必须全部进键。 */
export type PulseGrowthAdminPromoDetailCacheQuery = {
  mode: string;
  scope: string;
  queryMode?: string;
  date?: string;
  startDate?: string;
  endDate?: string;
};

/**
 * 版本键：写操作 `INCR` 即可让整族缓存失效。
 *
 * 相比 `delByPattern` 全 keyspace SCAN：写路径从 O(keyspace) 降到 O(1)，
 * 且不需要等待遍历完成；旧版本键不再被读取，随 TTL 自然过期。
 * 版本号由 `RefreshableCacheService` 读取并拼到缓存键末尾（见 `versionKey`）。
 */
export function buildPulseDashboardHomeVersionKey(): string {
  return 'pulse:dashboard:home:version';
}

export function buildPulseDashboardRevenueDetailVersionKey(): string {
  return 'pulse:dashboard:revenue-detail:version';
}

export function buildPulseMembershipAdminMemberListVersionKey(): string {
  return 'pulse:membership:admin:members:version';
}

/**
 * 开发者全量门店 ID 列表缓存键。
 *
 * 门店创建 / 注销后主动 DEL，避免 30s TTL 内列表陈旧。
 */
export const PULSE_DEV_STORE_IDS_CACHE_KEY = 'pulse:admin:dev:store-ids';

export function buildPulseGrowthAdminVersionKey(): string {
  return 'pulse:growth:admin:version';
}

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
  query: PulseSessionBootstrapCacheQuery,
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
  query: PulseOnboardingStatusCacheQuery,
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

/**
 * Home 页自定义收入区间。
 *
 * 自定义单日 / 区间必须进入缓存键：否则首次按自定义日期查询的结果
 * 会被同周期、同地区的默认查询命中复用，表现为筛选「时灵时不灵」。
 */
export interface PulseDashboardHomeCacheDateRange {
  customDate?: string | undefined;
  customRangeStart?: string | undefined;
  customRangeEnd?: string | undefined;
}

export function buildPulseDashboardHomeCacheKey(
  revenuePeriod: string,
  region: string | undefined,
  regionCode: string | undefined = undefined,
  dateRange: PulseDashboardHomeCacheDateRange = {},
): string {
  const regionSegment = encodeURIComponent(region ?? 'all');
  const regionCodeSegment = encodeURIComponent(regionCode ?? 'all');
  return [
    `pulse:dashboard:home:period:${revenuePeriod}`,
    `region:${regionSegment}`,
    `regionCode:${regionCodeSegment}`,
    `day:${toCacheSegment(dateRange.customDate)}`,
    `start:${toCacheSegment(dateRange.customRangeStart)}`,
    `end:${toCacheSegment(dateRange.customRangeEnd)}`,
  ].join(':');
}

export function buildPulseDashboardHomePattern(): string {
  return 'pulse:dashboard:home:period:*:region:*';
}

/**
 * 地区级联值在缓存键里的规范化片段。
 *
 * 级联值最终会拆成 `IN (...)` 集合参与过滤，集合与顺序 / 重复 / 逗号后空格无关；
 * 直接原样拼键会让 `310000,310100` 与 `310100,310000` 各存一份相同结果，
 * 造成缓存碎片。这里统一 trim、去空、去重、排序后再拼。
 */
function toRegionValuesCacheSegment(regionValues?: string): string {
  if (!regionValues) {
    return toCacheSegment(undefined);
  }

  const normalized = Array.from(
    new Set(
      regionValues
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean),
    ),
  ).sort();

  return normalized.length > 0
    ? normalized.join(',')
    : toCacheSegment(undefined);
}

export function buildPulseDashboardRevenueDetailCacheKey(
  query: PulseRevenueDetailCacheQuery,
): string {
  return [
    'pulse:dashboard:revenue-detail:v2',
    `period:${toCacheSegment(query.period)}`,
    `date:${toCacheSegment(query.date)}`,
    `start:${toCacheSegment(query.startDate)}`,
    `end:${toCacheSegment(query.endDate)}`,
    `regionValues:${toRegionValuesCacheSegment(query.regionValues)}`,
    `regionCode:${toCacheSegment(query.regionCode)}`,
    `provinceCode:${toCacheSegment(query.provinceCode)}`,
    `cityCode:${toCacheSegment(query.cityCode)}`,
    `districtCode:${toCacheSegment(query.districtCode)}`,
  ].join(':');
}

export function buildPulseDashboardRevenueDetailPattern(): string {
  return 'pulse:dashboard:revenue-detail:*';
}

export function buildPulseDashboardOverviewCacheKey(
  storeId: number,
  period: string,
): string {
  return `pulse:dashboard:overview:store:${storeId}:period:${period}`;
}

export function buildPulseDashboardOverviewPattern(storeId: number): string {
  return `pulse:dashboard:overview:store:${storeId}:period:*`;
}

/**
 * 总览 / 门店排行的门店维度版本键。
 *
 * 两个查询族都以 storeId 收敛，改成版本号后写路径只 INCR，
 * 不再为一次门店写操作遍历整个 keyspace。
 */
export function buildPulseDashboardOverviewVersionKey(storeId: number): string {
  return `pulse:dashboard:overview:ver:store:${storeId}`;
}

export function buildPulseDashboardStoresCacheKey(
  storeId: number,
  period: string,
): string {
  return `pulse:dashboard:stores:store:${storeId}:period:${period}`;
}

export function buildPulseDashboardStoresPattern(storeId: number): string {
  return `pulse:dashboard:stores:store:${storeId}:period:*`;
}

export function buildPulseGrowthEarningsOverviewCacheKey(
  storeId: number,
): string {
  return `pulse:growth:earnings:overview:store:${storeId}`;
}

export function buildPulseGrowthEarningsLogsCacheKey(
  storeId: number,
  typeFilter: string,
): string {
  return `pulse:growth:earnings:logs:store:${storeId}:type:${typeFilter}`;
}

export function buildPulseGrowthEarningsPatterns(
  storeId: number,
): readonly [string, string] {
  return [
    `pulse:growth:earnings:*:store:${storeId}`,
    `pulse:growth:earnings:*:store:${storeId}:*`,
  ] as const;
}

export function buildPulseGrowthEarningsPattern(storeId: number): string {
  return `pulse:growth:earnings:*:store:${storeId}:*`;
}

/**
 * 收益看板的门店维度版本键。
 *
 * 概览与流水缓存都以 storeId 收敛，改版本号后写路径恒定 O(1)，
 * 失效范围与原先两条 pattern 完全一致（不会波及别的门店）。
 */
export function buildPulseGrowthEarningsVersionKey(storeId: number): string {
  return `pulse:growth:earnings:ver:store:${storeId}`;
}

export function buildPulseGrowthAdminPartnerApplicationsCacheKey(
  query: PulseGrowthAdminListCacheQuery,
): string {
  return [
    'pulse:growth:admin:partner-applications',
    `mode:${toCacheSegment(query.mode)}`,
    `scope:${toCacheSegment(query.scope)}`,
    `tab:${toCacheSegment(query.tab ?? 'all')}`,
    `cursor:${toCacheSegment(query.cursor)}`,
    `limit:${toCacheSegment(query.limit)}`,
  ].join(':');
}

export function buildPulseGrowthAdminPayoutsCacheKey(
  query: PulseGrowthAdminListCacheQuery,
): string {
  return [
    'pulse:growth:admin:payouts',
    `mode:${toCacheSegment(query.mode)}`,
    `scope:${toCacheSegment(query.scope)}`,
    `tab:${toCacheSegment(query.tab ?? 'all')}`,
    `cursor:${toCacheSegment(query.cursor)}`,
    `limit:${toCacheSegment(query.limit)}`,
  ].join(':');
}

export function buildPulseGrowthAdminPromoDetailCacheKey(
  query: PulseGrowthAdminPromoDetailCacheQuery,
): string {
  return [
    'pulse:growth:admin:promo-detail',
    `mode:${toCacheSegment(query.mode)}`,
    `scope:${toCacheSegment(query.scope)}`,
    `queryMode:${toCacheSegment(query.queryMode ?? 'all')}`,
    `date:${toCacheSegment(query.date)}`,
    `start:${toCacheSegment(query.startDate)}`,
    `end:${toCacheSegment(query.endDate)}`,
  ].join(':');
}

export function buildPulseGrowthAdminPattern(): string {
  return 'pulse:growth:admin:*';
}

/**
 * 会员管理列表查询条件（全量筛选 + 排序 + 分页）。
 *
 * `scope` 表达数据可见范围：开发者是全局（`dev`），普通用户是所选门店
 * （`store:<id>`）。门店集合本身不进键，避免开发者每新增一家门店就让整批缓存失效。
 */
export type PulseMembershipAdminMemberListCacheQuery = {
  scope: string;
  status?: string;
  level?: string;
  partner?: boolean;
  expiry?: string;
  keyword?: string;
  pendingSubAccountBackfill?: boolean;
  renewalPriceAdjusted?: boolean;
  sortBy?: string;
  sortOrder?: string;
};

/**
 * 会员管理列表缓存键。
 *
 * 缓存的是「过滤 + 排序后的全量列表快照」，分页在缓存外切片，
 * 因此 page / pageSize 不进键：同一组筛选翻页只装配一次。
 * page 进键会让每次翻页都触发一轮全量装配，缓存反而放大成本。
 */
export function buildPulseMembershipAdminMemberListCacheKey(
  query: PulseMembershipAdminMemberListCacheQuery,
): string {
  return [
    'pulse:membership:admin:members',
    `scope:${toCacheSegment(query.scope)}`,
    `status:${toCacheSegment(query.status ?? 'all')}`,
    `level:${toCacheSegment(query.level ?? 'all')}`,
    `partner:${toCacheSegment(query.partner === true ? '1' : '0')}`,
    `expiry:${toCacheSegment(query.expiry ?? 'all')}`,
    `keyword:${toCacheSegment(query.keyword?.trim().toLowerCase())}`,
    `backfill:${toCacheSegment(query.pendingSubAccountBackfill === true ? '1' : '0')}`,
    `adjusted:${toCacheSegment(query.renewalPriceAdjusted === true ? '1' : '0')}`,
    `sort:${toCacheSegment(query.sortBy ?? 'default')}`,
    `order:${toCacheSegment(query.sortOrder ?? 'desc')}`,
  ].join(':');
}

export function buildPulseMembershipAdminMemberListPattern(): string {
  return 'pulse:membership:admin:members:*';
}

/**
 * 会员列表分页缓存键。
 *
 * 列表改为库内分页后，缓存粒度从「全量快照」变成「单页结果」：
 * 过滤条件 + 页码 + 页大小共同决定内容，键里必须带上分页参数，
 * 否则第 2 页会命中第 1 页的缓存。
 */
export function buildPulseMembershipAdminMemberPageCacheKey(
  query: PulseMembershipAdminMemberListCacheQuery,
  pagination: { page: number; pageSize: number },
): string {
  return [
    buildPulseMembershipAdminMemberListCacheKey(query),
    `page:${toCacheSegment(pagination.page)}`,
    `size:${toCacheSegment(pagination.pageSize)}`,
  ].join(':');
}

/** 会员列表统计缓存键：同一组筛选条件共享，与页码无关。 */
export function buildPulseMembershipAdminMemberStatsCacheKey(
  query: PulseMembershipAdminMemberListCacheQuery,
): string {
  return `${buildPulseMembershipAdminMemberListCacheKey(query)}:stats`;
}
