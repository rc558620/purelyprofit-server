import { Prisma } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import type { RedisService } from '../../redis/redis.service';
import { buildContainsPattern } from '../../shared/like.utils';
import { getShanghaiMonthStartMs } from '../../shared/shanghai-time.utils';
import { queryOnlineStats } from './dashboard-home.online.query';
import type {
  LoadPulseHomeRawDataParams,
  PulseHomeRawData,
  PulseHomeRevenueAggregate,
  PulseHomeRevenueTrendRow,
  PulseHomeScalarStats,
} from './dashboard-home.query.types';
import type { TimeRange } from './dashboard-time.utils';
import type {
  DashboardPartnerTopRow,
  DashboardRevenueTypeCountRow,
} from './dashboard.types';

// 兼容既有导入路径：外部仍可从本模块取到共享类型与在线查询函数。
export type {
  LoadPulseHomeRawDataParams,
  PulseHomeOnlineBucketRow,
  PulseHomeOnlineCounts,
  PulseHomeOnlineStats,
  PulseHomePromoSummary,
  PulseHomeRawData,
  PulseHomeRevenueAggregate,
  PulseHomeRevenueTrendRow,
  PulseHomeScalarStats,
} from './dashboard-home.query.types';
export { queryOnlineStats } from './dashboard-home.online.query';

/**
 * 合伙人地区筛选条件。
 *
 * 历史数据里 `store_partners.region` 既可能存地区名称（['广东省','深圳市']），
 * 也可能存行政区划编码（['440000','440300']），两种存量共存。
 * 因此这里对「名称」和「编码」各生成一条匹配规则并用 OR 连接，
 * 再对整条 region 数组做匹配（覆盖省 / 市 / 区三级），
 * 保证不论库里存的是哪种格式、筛的是哪一级，都能命中。
 */
function buildPartnerRegionCondition(
  region: string | undefined,
  regionCode: string | undefined,
): Prisma.Sql {
  const nameFilter = region?.trim();
  const codeFilter = regionCode?.trim();

  if (!nameFilter && !codeFilter) {
    return Prisma.empty;
  }

  const regionText = Prisma.sql`COALESCE(array_to_string(lp.region, ','), '')`;
  const conditions: Prisma.Sql[] = [];

  const namePattern = buildContainsPattern(nameFilter);
  if (namePattern) {
    conditions.push(Prisma.sql`${regionText} ILIKE ${namePattern} ESCAPE '\\'`);
  }

  const codePattern = buildContainsPattern(codeFilter);
  if (codePattern) {
    conditions.push(Prisma.sql`${regionText} LIKE ${codePattern} ESCAPE '\\'`);
  }

  return Prisma.sql`AND (${Prisma.join(conditions, ' OR ')})`;
}

/**
 * 查询合伙人推广排行 TOP5。
 *
 * 执行计划说明：
 * - CTE latest_partners: DISTINCT ON (store_id) 走 (store_id, reviewed_at) 索引
 * - 主查询 JOIN store_membership_promo_records 走 (store_id, has_charged) 索引
 * - 结果集小（LIMIT 5），聚合在 CTE 过滤后执行，性能可接受
 * - 地区条件走 array_to_string + ILIKE，无法走索引，但仅过滤少量 CTE 行，影响可忽略
 * - 地区同时按「名称 OR 编码」匹配，兼容 region 存名称与存编码两种历史数据
 */
export function queryPartnerTop(
  prisma: PrismaService,
  region: string | undefined,
  regionCode: string | undefined = undefined,
): Promise<DashboardPartnerTopRow[]> {
  const regionCondition = buildPartnerRegionCondition(region, regionCode);

  return prisma.$queryRaw<DashboardPartnerTopRow[]>`
    WITH latest_partners AS (
      SELECT DISTINCT ON (sp.store_id)
        sp.store_id AS "storeId",
        sp.name,
        sp.region
      FROM store_partners sp
      WHERE sp.status = 'approved'::"PartnerAccountStatus"
        AND sp.deleted_at IS NULL
      ORDER BY
        sp.store_id,
        sp.reviewed_at DESC NULLS LAST,
        sp.joined_at DESC NULLS LAST,
        sp.id DESC
    )
    SELECT
      lp."storeId" AS "id",
      lp.name,
      lp.region,
      COUNT(pr.id)::int AS orders,
      COALESCE(SUM(pr.charged_amount), 0)::int AS revenue
    FROM latest_partners lp
    JOIN store_membership_promo_records pr
      ON pr.store_id = lp."storeId"
     AND pr.has_charged = true
    WHERE lp.name IS NOT NULL
    ${regionCondition}
    GROUP BY lp."storeId", lp.name, lp.region
    ORDER BY revenue DESC, orders DESC, lp.name ASC
    LIMIT 5
  `;
}

/**
 * 首页营收趋势分桶。
 *
 * 订单时间列是 `timestamp without time zone`（存 UTC 墙钟），这里先按 UTC 解释、
 * 再转上海时区后截断，最后还原成「分桶起点的 UTC 毫秒」；
 * JS 侧只按 displayPeriod 生成标签，不再遍历订单行。
 */
export async function queryHomeRevenueTrend(
  prisma: PrismaService,
  currentRange: TimeRange,
  granularity: 'hour' | 'day',
): Promise<PulseHomeRevenueTrendRow[]> {
  const query = Prisma.sql`
    SELECT
      (extract(epoch from (
        date_trunc(${Prisma.raw(`'${granularity}'`)},
          (created_at AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Shanghai'
        ) AT TIME ZONE 'Asia/Shanghai'
      )) * 1000)::double precision AS "bucketMs",
      SUM(amount)::int AS amount
    FROM store_membership_orders
    WHERE status = 'paid'::"MembershipOrderStatus"
      AND payment_channel <> 'gift'::"MembershipPaymentChannel"
      AND created_at >= ${new Date(currentRange.start)}
      AND created_at <= ${new Date(currentRange.end)}
    GROUP BY 1
    ORDER BY 1
  `;

  return prisma.$queryRaw<PulseHomeRevenueTrendRow[]>(query);
}

/**
 * 合并查询：原 4 个独立标量统计（totalPartners / activePartnerCount /
 * pendingApplicationCount / newThisMonthPartners）合并为一条 raw SQL。
 *
 * 各统计分别落在不同表，用子查询标量聚合一次性拿回，减少 4 次 DB 往返为 1 次。
 *
 * `activePartnerCount` 是对 `store_member_metrics` 的全表 SUM，无 WHERE 条件限制。
 * 这个值只在合伙人审批/状态变更时才变（频率极低），加 60s Redis 缓存后
 * 不再每次首页缓存 miss 都全表扫描。
 *
 * 容错：若 `store_member_metrics` 表尚未迁移落地（迁移 `20261205140000` /
 * `20261205150000` 未执行），降级为原始 join count，保证首页不因 schema
 * 时序问题 500 崩溃。迁移落地后自动走物化路径，无需改代码。
 */
const ACTIVE_PARTNER_COUNT_CACHE_KEY =
  'pulse:dashboard:home:active-partner-count';
const ACTIVE_PARTNER_COUNT_CACHE_TTL_SECONDS = 60;

/** 检测是否为「表不存在」错误（PostgreSQL error code 42P01）。 */
function isMissingTableError(error: unknown): boolean {
  const message =
    error instanceof Error
      ? error.message.toLowerCase()
      : String(error).toLowerCase();

  if (
    !message.includes('store_member_metrics') &&
    !message.includes('pulse_member_states')
  ) {
    return false;
  }

  return message.includes('does not exist');
}

async function loadActivePartnerCount(
  prisma: PrismaService,
  redisService: RedisService,
): Promise<number> {
  const cached = await redisService.getJson<number>(
    ACTIVE_PARTNER_COUNT_CACHE_KEY,
  );
  if (typeof cached === 'number') {
    return cached;
  }

  let count: number;
  try {
    const rows = await prisma.$queryRaw<Array<{ count: bigint | number }>>`
      SELECT COALESCE(SUM(m.active_partner_flag), 0)::int AS count
      FROM store_member_metrics m
    `;
    count = Number(rows[0]?.count ?? 0);
  } catch (error: unknown) {
    if (!isMissingTableError(error)) {
      throw error;
    }

    // store_member_metrics 表尚未迁移落地，降级为原始 join count
    const rows = await prisma.$queryRaw<Array<{ count: bigint | number }>>`
      SELECT COUNT(DISTINCT sp.store_id)::int AS count
      FROM store_partners sp
      JOIN stores s ON s.id = sp.store_id
      JOIN store_membership_promo_records mpr ON mpr.store_id = s.id
      WHERE sp.deleted_at IS NULL
        AND sp.status = 'approved'::"PartnerAccountStatus"
        AND mpr.has_charged = true
    `;
    count = Number(rows[0]?.count ?? 0);
  }

  await redisService.setJson(
    ACTIVE_PARTNER_COUNT_CACHE_KEY,
    count,
    ACTIVE_PARTNER_COUNT_CACHE_TTL_SECONDS,
  );
  return count;
}

async function loadHomeScalarStats(
  prisma: PrismaService,
  redisService: RedisService,
  now: Date,
): Promise<PulseHomeScalarStats> {
  const monthStart = new Date(getShanghaiMonthStartMs(now.getTime()));

  const [activePartnerCount, rows] = await Promise.all([
    loadActivePartnerCount(prisma, redisService),
    prisma.$queryRaw<Array<Omit<PulseHomeScalarStats, 'activePartnerCount'>>>`
      SELECT
        (SELECT COUNT(*) FROM store_partners sp WHERE sp.deleted_at IS NULL AND sp.status = 'approved'::"PartnerAccountStatus")::int AS "totalPartners",
        (SELECT COUNT(*) FROM store_partner_applications sa WHERE sa.status = 'pending')::int AS "pendingApplicationCount",
        (SELECT COUNT(*) FROM store_partners sp WHERE sp.deleted_at IS NULL AND sp.status = 'approved'::"PartnerAccountStatus" AND sp.joined_at >= ${monthStart})::int AS "newThisMonthPartners"
    `,
  ]);

  const row = rows[0];
  return {
    totalPartners: row?.totalPartners ?? 0,
    activePartnerCount,
    pendingApplicationCount: row?.pendingApplicationCount ?? 0,
    newThisMonthPartners: row?.newThisMonthPartners ?? 0,
  };
}

/**
 * 合并查询：原 previousRevenue aggregate + revenueTypeCounts groupBy 合并为一条 raw SQL。
 *
 * 环比汇总用标量子查询，类型分布用 FILTER 聚合在一条 SQL 里同时产出，
 * 减少两次独立扫表为一次。
 */
async function loadHomeRevenueAggregate(
  prisma: PrismaService,
  currentRange: TimeRange,
  previousRange: TimeRange,
): Promise<PulseHomeRevenueAggregate> {
  const rows = await prisma.$queryRaw<
    Array<{
      previousRevenueTotalCents: number;
      revenueTypeCounts: DashboardRevenueTypeCountRow[];
    }>
  >`SELECT
      COALESCE((
        SELECT SUM(amount)::int FROM store_membership_orders
        WHERE status = 'paid'::"MembershipOrderStatus"
          AND payment_channel <> 'gift'::"MembershipPaymentChannel"
          AND created_at >= ${new Date(previousRange.start)}
          AND created_at <= ${new Date(previousRange.end)}
      ), 0) AS "previousRevenueTotalCents",
      COALESCE(
        json_agg(
          json_build_object(
            'planId', plan_id::text,
            'count', cnt
          )
        ) FILTER (WHERE plan_id IS NOT NULL),
        '[]'::json
      ) AS "revenueTypeCounts"
    FROM (
      SELECT plan_id, COUNT(*)::int AS cnt
      FROM store_membership_orders
      WHERE status = 'paid'::"MembershipOrderStatus"
        AND payment_channel <> 'gift'::"MembershipPaymentChannel"
        AND created_at >= ${new Date(currentRange.start)}
        AND created_at <= ${new Date(currentRange.end)}
      GROUP BY plan_id
    ) t`;

  const row = rows[0];
  if (!row) {
    return { previousRevenueTotalCents: 0, revenueTypeCounts: [] };
  }

  return {
    previousRevenueTotalCents: row.previousRevenueTotalCents,
    revenueTypeCounts: Array.isArray(row.revenueTypeCounts)
      ? (row.revenueTypeCounts as DashboardRevenueTypeCountRow[])
      : [],
  };
}

export async function loadPulseHomeRawData(
  prisma: PrismaService,
  redisService: RedisService,
  params: LoadPulseHomeRawDataParams,
): Promise<PulseHomeRawData> {
  const { region, regionCode, revenueRange, now } = params;
  const { currentRange, previousRange, displayPeriod } = revenueRange;
  const trendGranularity = displayPeriod === 'today' ? 'hour' : 'day';

  // 原 10 路并发合并为 6 路：
  // - 4 个标量统计 → 1 条 loadHomeScalarStats（activePartnerCount 走 Redis 短缓存）
  // - previousRevenue + revenueTypeCounts → 1 条 loadHomeRevenueAggregate
  // - queryOnlineStats 内部 2 条 → 1 条
  const [
    partnerTopRows,
    revenueTrendRows,
    revenueAggregate,
    scalarStats,
    promoRecordSummary,
    online,
  ] = await Promise.all([
    queryPartnerTop(prisma, region, regionCode),
    queryHomeRevenueTrend(prisma, currentRange, trendGranularity),
    loadHomeRevenueAggregate(prisma, currentRange, previousRange),
    loadHomeScalarStats(prisma, redisService, now),
    prisma.storeMembershipPromoRecord.aggregate({
      where: { hasCharged: true },
      _count: { _all: true },
      _sum: { chargedAmount: true },
    }),
    queryOnlineStats(prisma, now),
  ]);

  return {
    totalPartners: scalarStats.totalPartners,
    activePartnerCount: scalarStats.activePartnerCount,
    pendingApplicationCount: scalarStats.pendingApplicationCount,
    newThisMonthPartners: scalarStats.newThisMonthPartners,
    revenueTrendRows,
    previousRevenueTotalCents: revenueAggregate.previousRevenueTotalCents,
    partnerTopRows,
    promoSummary: {
      totalOrders: promoRecordSummary._count._all,
      totalChargedCents: promoRecordSummary._sum.chargedAmount ?? 0,
    },
    revenueTypeCounts: revenueAggregate.revenueTypeCounts,
    online,
  };
}
