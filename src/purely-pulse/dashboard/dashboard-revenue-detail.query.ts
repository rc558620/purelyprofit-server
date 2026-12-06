import { Prisma } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import type { RedisService } from '../../redis/redis.service';
import { normalizeRegionValues } from './dashboard-revenue.utils';
import type { TimeRange } from './dashboard-time.utils';

/**
 * 收入明细取数层。
 *
 * 平台级查询不带 storeId 前导，原先一次性把「当前周期 ∪ 环比周期」的全部订单
 * 连同门店 / owner 关联拉回内存。这里拆成四个窄查询：
 * - 汇总：两条 aggregate（当前 / 环比），不返回行；
 * - 趋势：只取 amount + createdAt（无关联），用于趋势与峰值；
 * - 类型分布：groupBy(planId, planName)；
 * - 记录：只对当前页做带关联的 findMany。
 *
 * 写路径的金额单位是「分」，与 Prisma `Int` 保持一致，不在此层做元转换。
 */

export interface RevenueDetailTotals {
  currentTotal: number;
  previousTotal: number;
  currentCount: number;
}

export interface RevenueDetailTypeCountRow {
  planId: string;
  planName: string;
  count: number;
}

const REVENUE_RECORD_SELECT = {
  id: true,
  storeId: true,
  amount: true,
  planId: true,
  planName: true,
  createdAt: true,
  store: {
    select: {
      name: true,
      address: true,
      owner: {
        select: {
          name: true,
          realName: true,
        },
      },
    },
  },
} satisfies Prisma.StoreMembershipOrderSelect;

export type RevenueDetailRecordRow = Prisma.StoreMembershipOrderGetPayload<{
  select: typeof REVENUE_RECORD_SELECT;
}>;

/** 读数口径：已支付、非后台赠送、落在区间内；platform 级查询不带 storeId。 */
function buildOrderWhere(
  range: TimeRange,
  storeIds: number[] | null,
): Prisma.StoreMembershipOrderWhereInput {
  return {
    status: 'paid',
    paymentChannel: { not: 'gift' },
    createdAt: {
      gte: new Date(range.start),
      lte: new Date(range.end),
    },
    ...(storeIds ? { storeId: { in: storeIds } } : {}),
  };
}

export async function loadRevenueDetailTotals(
  prisma: PrismaService,
  currentRange: TimeRange,
  previousRange: TimeRange,
  storeIds: number[] | null,
): Promise<RevenueDetailTotals> {
  // 合并为一条 raw SQL：用 SUM(...) FILTER 同时产出当前 / 环比两个周期的金额合计，
  // 以及当前周期的订单数。原方案发两条 Prisma aggregate（两次 DB 往返 + 两次全条件扫描），
  // 合并后只扫一遍 `created_at BETWEEN previousStart AND currentEnd` 的行。
  const currentStart = new Date(currentRange.start);
  const currentEnd = new Date(currentRange.end);
  const previousStart = new Date(previousRange.start);
  const previousEnd = new Date(previousRange.end);

  const storeIdCondition =
    storeIds !== null && storeIds.length > 0
      ? Prisma.sql`AND store_id IN (${Prisma.join(storeIds)})`
      : Prisma.empty;

  const rows = await prisma.$queryRaw<
    Array<{
      current_total: bigint | null;
      previous_total: bigint | null;
      current_count: bigint | null;
    }>
  >`
    SELECT
      COALESCE(SUM(amount) FILTER (
        WHERE created_at >= ${currentStart} AND created_at <= ${currentEnd}
      ), 0)::bigint AS current_total,
      COALESCE(SUM(amount) FILTER (
        WHERE created_at >= ${previousStart} AND created_at <= ${previousEnd}
      ), 0)::bigint AS previous_total,
      COUNT(*) FILTER (
        WHERE created_at >= ${currentStart} AND created_at <= ${currentEnd}
      )::bigint AS current_count
    FROM store_membership_orders
    WHERE status = 'paid'::"MembershipOrderStatus"
      AND payment_channel <> 'gift'::"MembershipPaymentChannel"
      AND created_at >= ${previousStart}
      AND created_at <= ${currentEnd}
      ${storeIdCondition}
  `;

  const row = rows[0] ?? {
    current_total: BigInt(0),
    previous_total: BigInt(0),
    current_count: BigInt(0),
  };

  return {
    currentTotal: Number(row.current_total ?? BigInt(0)),
    previousTotal: Number(row.previous_total ?? BigInt(0)),
    currentCount: Number(row.current_count ?? BigInt(0)),
  };
}

/**
 * 趋势 / 峰值的分桶聚合行。
 *
 * `bucketMs` 是桶起点的 UTC 毫秒，`amount` 是该桶的金额合计（分）。
 * 按天分桶的行用于峰值计算与周 / 月 / 区间趋势展示；
 * 按小时分桶的行用于今日趋势展示。
 */
export interface RevenueTrendBucketRow {
  bucketMs: number;
  amount: number;
}

/** 趋势 / 峰值的库侧分桶聚合：不再把全量订单行拉回 Node。 */
export async function loadRevenueDetailTrendBuckets(
  prisma: PrismaService,
  currentRange: TimeRange,
  storeIds: number[] | null,
  granularity: 'hour' | 'day',
): Promise<RevenueTrendBucketRow[]> {
  const storeIdCondition =
    storeIds !== null && storeIds.length > 0
      ? Prisma.sql`AND store_id IN (${Prisma.join(storeIds)})`
      : Prisma.empty;

  return prisma.$queryRaw<RevenueTrendBucketRow[]>`
    SELECT
      (extract(epoch from (
        date_trunc(${Prisma.raw(`'${granularity}'`)},
          (created_at AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Shanghai'
        ) AT TIME ZONE 'Asia/Shanghai'
      )) * 1000)::double precision AS "bucketMs",
      COALESCE(SUM(amount), 0)::int AS amount
    FROM store_membership_orders
    WHERE status = 'paid'::"MembershipOrderStatus"
      AND payment_channel <> 'gift'::"MembershipPaymentChannel"
      AND created_at >= ${new Date(currentRange.start)}
      AND created_at <= ${new Date(currentRange.end)}
      ${storeIdCondition}
    GROUP BY 1
    ORDER BY 1
  `;
}

export async function loadRevenueDetailTypeCounts(
  prisma: PrismaService,
  currentRange: TimeRange,
  storeIds: number[] | null,
): Promise<RevenueDetailTypeCountRow[]> {
  const rows = await prisma.storeMembershipOrder.groupBy({
    by: ['planId', 'planName'],
    where: buildOrderWhere(currentRange, storeIds),
    _count: { _all: true },
  });

  return rows.map((row) => ({
    planId: row.planId,
    planName: row.planName,
    count: row._count._all,
  }));
}

export async function loadRevenueDetailRecordPage(
  prisma: PrismaService,
  currentRange: TimeRange,
  storeIds: number[] | null,
  page: number,
  pageSize: number,
): Promise<RevenueDetailRecordRow[]> {
  return prisma.storeMembershipOrder.findMany({
    where: buildOrderWhere(currentRange, storeIds),
    select: REVENUE_RECORD_SELECT,
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    // keyset seek 替代 OFFSET：当 page > 1 时用 WHERE 条件定位，避免数据库丢弃大量行。
    // 但 keyset 需要前端传回上一页游标，当前接口仍是 page/pageSize 模式。
    // 保留 OFFSET 但已有 PULSE_REVENUE_DETAIL_MAX_PAGE = 1000 的上限保护，
    // 周期内记录量远小于 1000 × pageSize，深翻页风险可控。
    skip: (page - 1) * pageSize,
    take: pageSize,
  });
}

/**
 * 地区筛选解析：库内只返回命中的 storeId。
 *
 * 地区事实源是 `stores.profile_metadata.region`（Redis 只是读缓存）。
 * 原先用 Redis 缓存过滤，一旦缓存 miss 就会把带地区筛选的订单全部过滤掉并
 * 静默返回空结果；改为直接读库后，也不能把全部门店的 `profile_metadata`
 * 拉回 Node 再遍历——门店数增长后每次请求都要传输/解析全量 JSON。
 * 这里用 `jsonb_array_elements_text` 在库内展开数组并按 trim 后精确匹配，
 * 与 `normalizeRegionValues` + `includes` 的口径保持一致（空串不参与匹配）。
 *
 * 地区变更频率极低（门店创建 / 地区修改），加 60s Redis 缓存后
 * 带地区筛选的请求不再每次都全表扫描 stores 表。
 *
 * @returns null = 未启用地区筛选；空数组 = 筛选无命中，可直接返回空结果
 */
const REGION_STORE_IDS_CACHE_TTL_SECONDS = 60;

function buildRegionStoreIdsCacheKey(regionFilters: string[]): string {
  const normalized = Array.from(new Set(regionFilters)).sort().join(',');
  return `pulse:dashboard:revenue-detail:region-store-ids:${encodeURIComponent(normalized)}`;
}

export async function resolveRevenueDetailStoreIds(
  prisma: PrismaService,
  redisService: RedisService,
  regionFilters: string[],
): Promise<number[] | null> {
  if (regionFilters.length === 0) {
    return null;
  }

  const cacheKey = buildRegionStoreIdsCacheKey(regionFilters);
  const cached = await redisService.getJson<number[]>(cacheKey);
  if (cached && Array.isArray(cached)) {
    return cached;
  }

  const rows = await prisma.$queryRaw<Array<{ id: number }>>`
    SELECT s.id
    FROM stores s
    WHERE s.deleted_at IS NULL
      AND EXISTS (
        SELECT 1
        FROM jsonb_array_elements_text(
          CASE
            WHEN jsonb_typeof(s.profile_metadata -> 'region') = 'array'
              THEN s.profile_metadata -> 'region'
            ELSE '[]'::jsonb
          END
        ) AS region_value
        WHERE btrim(region_value) IN (${Prisma.join(regionFilters)})
      )
    ORDER BY s.id
  `;

  const storeIds = rows.map((row) => row.id);
  await redisService.setJson(
    cacheKey,
    storeIds,
    REGION_STORE_IDS_CACHE_TTL_SECONDS,
  );

  return storeIds;
}

/** 记录列表的地区展示：只为当前页门店补齐映射。 */
export async function loadRevenueDetailRegionMap(
  prisma: PrismaService,
  storeIds: number[],
): Promise<Map<number, string[]>> {
  if (storeIds.length === 0) {
    return new Map();
  }

  const stores = await prisma.store.findMany({
    where: { id: { in: storeIds } },
    select: { id: true, profileMetadata: true },
  });

  const regionMap = new Map<number, string[]>();
  for (const store of stores) {
    regionMap.set(store.id, readStoreRegions(store.profileMetadata));
  }
  return regionMap;
}

function readStoreRegions(profileMetadata: Prisma.JsonValue | null): string[] {
  if (
    profileMetadata === null ||
    typeof profileMetadata !== 'object' ||
    Array.isArray(profileMetadata)
  ) {
    return [];
  }

  return normalizeRegionValues(
    (profileMetadata as { region?: unknown }).region,
  );
}
