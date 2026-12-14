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
