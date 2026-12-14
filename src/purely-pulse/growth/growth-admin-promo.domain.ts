import type {
  AdminPromoPartnerAggregateRow,
  AdminPromoPartnerRecord,
} from './growth-admin.query';
import { formatDateTime, parseDateOnly } from './growth-admin.shared';
import { getShanghaiDayStartMs } from '../../shared/shanghai-time.utils';
import {
  addPromoBucket,
  buildPromoSeriesForAll,
  sortPromoSeries,
} from './growth-admin-promo-series';
import type {
  AdminPromoPeriodRecord,
  PromoMetricRecord,
} from './growth-admin-promo-series';

export interface PulseAdminPromoDetailResponse {
  regions: Array<{
    province: string;
    city?: string;
    partnerCount: number;
    totalOrders: number;
    totalRevenue: number;
    growth: number;
  }>;
  partners: Array<{
    id: string;
    name: string;
    province: string;
    city: string;
    district?: string;
    orders: number;
    revenue: number;
    growth: number;
    avatar: string;
    avatarUrl?: string;
    rank: number;
    joinDate: string;
    phone: string;
    series: {
      day: Array<{
        label: string;
        orders: number;
        revenue: number;
      }>;
      month: Array<{
        label: string;
        orders: number;
        revenue: number;
      }>;
      year: Array<{
        label: string;
        orders: number;
        revenue: number;
      }>;
    };
  }>;
}

type PromoDateRange = {
  startAt: Date | null;
  endAt: Date | null;
};

type AdminPromoPartnerItem = PulseAdminPromoDetailResponse['partners'][number];
type AdminPromoRegionItem = PulseAdminPromoDetailResponse['regions'][number];

/**
 * 从库内聚合行（`queryAdminPromoPartnerAggregates`）构建推广详情响应。
 *
 * 聚合行已按 (storeId × day/month/year label) 分组，只需在 Node 内按 storeId
 * 归拢合伙人维度信息 + 合并 series，不再需要逐行过滤与分桶。
 */
export function buildAdminPromoDetailResponseFromAggregates(
  rows: AdminPromoPartnerAggregateRow[],
): PulseAdminPromoDetailResponse {
  const byStore = new Map<number, AdminPromoPartnerAggregateRow[]>();
  for (const row of rows) {
    const list = byStore.get(row.storeId);
    if (list) {
      list.push(row);
    } else {
      byStore.set(row.storeId, [row]);
    }
  }

  const partnerItems = [...byStore.values()]
    .map((storeRows) => mapAggregateStoreToPartner(storeRows))
    .sort((left, right) => {
      if (right.revenue !== left.revenue) {
        return right.revenue - left.revenue;
      }
      return right.orders - left.orders;
    })
    .map((partner, index) => ({
      ...partner,
      rank: index + 1,
    }));

  return {
    regions: buildPromoRegions(partnerItems),
    partners: partnerItems,
  };
}

/** 把同一 storeId 的多行聚合结果合并为一个合伙人条目。 */
function mapAggregateStoreToPartner(
  storeRows: AdminPromoPartnerAggregateRow[],
): AdminPromoPartnerItem {
  const first = storeRows[0];
  const partnerName =
    first.partnerName?.trim() ||
    first.ownerName?.trim() ||
    first.storeName.trim() ||
    `商家 ${first.storeId}`;
  const province = first.partnerRegion[0] ?? '';
  const city = (first.partnerRegion[1] ?? province) || '未知';
  const district = first.partnerRegion[2] ?? undefined;

  let totalOrders = 0;
  let totalRevenue = 0;
  const dayMap = new Map<string, AdminPromoPeriodRecord>();
  const monthMap = new Map<string, AdminPromoPeriodRecord>();
  const yearMap = new Map<string, AdminPromoPeriodRecord>();

  for (const row of storeRows) {
    totalOrders += row.orderCount;
    totalRevenue += row.revenueFen;

    if (row.dayLabel) {
      addPromoBucket(dayMap, row.dayLabel, row.revenueFen, row.orderCount);
    }
    if (row.monthLabel) {
      addPromoBucket(monthMap, row.monthLabel, row.revenueFen, row.orderCount);
    }
    if (row.yearLabel) {
      addPromoBucket(yearMap, row.yearLabel, row.revenueFen, row.orderCount);
    }
  }

  return {
    id: String(first.storeId),
    name: partnerName,
    province,
    city,
    district,
    orders: totalOrders,
    revenue: totalRevenue,
    growth: 0,
    avatar: partnerName.slice(0, 1) || '合',
    avatarUrl: first.ownerAvatar ?? undefined,
    rank: 0,
    joinDate: formatDateTime(first.joinedAt ?? new Date(0)),
    phone: first.partnerPhone?.trim() || '--',
    series: {
      day: sortPromoSeries(dayMap, 'day'),
      month: sortPromoSeries(monthMap, 'month'),
      year: sortPromoSeries(yearMap, 'year'),
    },
  };
}

export function buildAdminPromoDetailResponse(
  partners: AdminPromoPartnerRecord[],
  dateRange: PromoDateRange,
): PulseAdminPromoDetailResponse {
  const partnerItems = partners
    .map((partner) => mapAdminPromoPartner(partner, dateRange))
    .sort((left, right) => {
      if (right.revenue !== left.revenue) {
        return right.revenue - left.revenue;
      }
      return right.orders - left.orders;
    })
    .map((partner, index) => ({
      ...partner,
      rank: index + 1,
    }));

  return {
    regions: buildPromoRegions(partnerItems),
    partners: partnerItems,
  };
}

export function resolvePromoDateRange(
  rawQuery: Record<string, unknown>,
): PromoDateRange {
  const queryMode =
    typeof rawQuery.queryMode === 'string' ? rawQuery.queryMode : '';
  if (queryMode === 'day' && typeof rawQuery.date === 'string') {
    const day = parseDateOnly(rawQuery.date);
    if (!day) {
      return { startAt: null, endAt: null };
    }

    return {
      startAt: buildDayBoundary(day, 'start'),
      endAt: buildDayBoundary(day, 'end'),
    };
  }

  if (queryMode === 'range') {
    const startAt =
      typeof rawQuery.startDate === 'string'
        ? parseDateOnly(rawQuery.startDate)
        : null;
    const endAt =
      typeof rawQuery.endDate === 'string'
        ? parseDateOnly(rawQuery.endDate)
        : null;

    return {
      startAt: startAt ? buildDayBoundary(startAt, 'start') : null,
      endAt: endAt ? buildDayBoundary(endAt, 'end') : null,
    };
  }

  return { startAt: null, endAt: null };
}

function mapAdminPromoPartner(
  partner: AdminPromoPartnerRecord,
  dateRange: PromoDateRange,
): AdminPromoPartnerItem {
  const metrics = partner.store.membershipPromoRecords
    .map((record) => toPromoMetricRecord(record))
    .filter((record): record is PromoMetricRecord => record !== null)
    .filter((record) => matchesPromoDateRange(record.recordAt, dateRange));

  const series = buildPromoSeriesForAll(metrics);
  const partnerName =
    partner.name?.trim() ||
    partner.store.owner.name?.trim() ||
    partner.store.name.trim() ||
    `商家 ${partner.storeId}`;
  const province = partner.region[0] ?? '';
  const city = (partner.region[1] ?? province) || '未知';
  const district = partner.region[2] ?? undefined;
  // 金额均为整数分，直接累加，不做 Decimal 构造。
  const revenue = metrics.reduce(
    (sum, record) => sum + record.chargedAmount,
    0,
  );

  return {
    id: String(partner.storeId),
    name: partnerName,
    province,
    city,
    district,
    orders: metrics.length,
    revenue,
    growth: 0,
    avatar: partnerName.slice(0, 1) || '合',
    avatarUrl: partner.store.owner.avatar ?? undefined,
    rank: 0,
    joinDate: formatDateTime(partner.joinedAt ?? new Date(0)),
    phone: partner.phone?.trim() || '--',
    series,
  };
}

function buildPromoRegions(
  partners: AdminPromoPartnerItem[],
): AdminPromoRegionItem[] {
  const regionMap = new Map<string, AdminPromoRegionItem>();

  partners.forEach((partner) => {
    const province = partner.province || partner.city || '未知地区';
    const existing = regionMap.get(province);
    if (existing) {
      existing.partnerCount += 1;
      existing.totalOrders += partner.orders;
      existing.totalRevenue += partner.revenue;
      existing.growth = Math.max(existing.growth, partner.growth);
      return;
    }

    regionMap.set(province, {
      province,
      city: undefined,
      partnerCount: 1,
      totalOrders: partner.orders,
      totalRevenue: partner.revenue,
      growth: partner.growth,
    });
  });

  return [...regionMap.values()].sort((left, right) => {
    if (right.partnerCount !== left.partnerCount) {
      return right.partnerCount - left.partnerCount;
    }
    return right.totalRevenue - left.totalRevenue;
  });
}

function buildDayBoundary(date: Date, side: 'start' | 'end'): Date {
  const dayStart = getShanghaiDayStartMs(date.getTime());
  if (side === 'start') {
    return new Date(dayStart);
  }

  return new Date(dayStart + 86_400_000 - 1);
}

function toPromoMetricRecord(record: {
  chargedAmount: number | null;
  chargedAt: Date | null;
  registeredAt: Date;
}): PromoMetricRecord | null {
  const recordAt = record.chargedAt ?? record.registeredAt;
  if (!recordAt) {
    return null;
  }

  return {
    recordAt,
    chargedAmount: record.chargedAmount ?? 0,
  };
}

function matchesPromoDateRange(date: Date, range: PromoDateRange): boolean {
  if (range.startAt && date.getTime() < range.startAt.getTime()) {
    return false;
  }

  if (range.endAt && date.getTime() > range.endAt.getTime()) {
    return false;
  }

  return true;
}
