import { toCacheSegment } from '../redis/cache-keys.shared';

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

export function buildPulseGrowthAdminVersionKey(): string {
  return 'pulse:growth:admin:version';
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
