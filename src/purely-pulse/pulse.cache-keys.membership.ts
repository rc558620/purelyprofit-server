import { toCacheSegment } from '../redis/cache-keys.shared';

export function buildPulseMembershipAdminMemberListVersionKey(): string {
  return 'pulse:membership:admin:members:version';
}

/**
 * 会员详情 Redis 缓存键。
 *
 * 写路径（调分 / 调豆 / 改档 / 封禁 / 子账号 / 改价 / 重置锁定价）完成后必须显式删除，
 * 否则详情页紧接着的 silent 刷新会在 TTL 内读到旧快照。
 */
export function buildPulseMembershipAdminMemberDetailCacheKey(
  storeId: number,
): string {
  return `pulse:membership:member-detail:store:${storeId}`;
}

/**
 * 开发者全量门店 ID 列表缓存键。
 *
 * 会员访问控制与会员缓存失效共用；门店创建 / 注销后主动 DEL，
 * 避免 30s TTL 内列表陈旧。
 */
export const PULSE_DEV_STORE_IDS_CACHE_KEY = 'pulse:admin:dev:store-ids';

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
