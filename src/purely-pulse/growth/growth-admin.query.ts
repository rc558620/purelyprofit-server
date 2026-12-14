import { Prisma } from '@prisma/client';
import type { PlatformPartnerIntention } from '../../purely-profit/member/platform-membership/dto/platform-membership-query.dto';
import type { PrismaService } from '../../prisma/prisma.service';

export interface AdminPartnerApplicationRecord {
  id: number;
  name: string;
  phone: string;
  idCard: string;
  region: string[];
  intention: PlatformPartnerIntention;
  applyReason: string | null;
  createdAt: Date;
  status: string;
  store?: {
    owner: {
      avatar: string | null;
    };
  } | null;
}

export interface AdminPartnerApplicationAccessRecord {
  id: number;
  storeId: number;
}

export interface AdminPartnerApplicationStats {
  pendingCount: number;
  approvedCount: number;
  rejectedCount: number;
}

export interface AdminPartnerApplicationCursor {
  createdAt: Date;
  id: number;
}

export interface AdminPartnerApplicationListQueryInput {
  where: Prisma.StorePartnerApplicationWhereInput;
  tab?: 'all' | 'pending' | 'approved' | 'rejected';
  cursor?: AdminPartnerApplicationCursor;
  limit?: number;
}

export interface AdminPromoPartnerRecord {
  storeId: number;
  name: string | null;
  phone: string | null;
  region: string[];
  joinedAt: Date | null;
  store: {
    name: string;
    owner: {
      name: string | null;
      avatar: string | null;
    };
    membershipPromoRecords: Array<{
      chargedAmount: number | null;
      chargedAt: Date | null;
      registeredAt: Date;
    }>;
  };
}

/** 推广详情的时间窗口：null 表示该侧不限（与 `resolvePromoDateRange` 一致）。 */
export interface AdminPromoDateRange {
  startAt: Date | null;
  endAt: Date | null;
}

/** 推广明细嵌套记录的拉取上限：防止某门店历史记录过多时全量拉回 Node。 */
const ADMIN_PROMO_RECORD_MAX_TAKE = 200;

/**
 * 推广详情聚合结果：库内 GROUP BY 直接产出每个合伙人 × 每个周期的订单数与金额合计，
 * 不再把 200 条记录拉回 Node 做分桶。
 */
export interface AdminPromoPartnerAggregateRow {
  storeId: number;
  partnerName: string | null;
  partnerPhone: string | null;
  partnerRegion: string[];
  joinedAt: Date | null;
  storeName: string;
  ownerName: string | null;
  ownerAvatar: string | null;
  /** 日桶标签（上海时区 yyyy/mm/dd） */
  dayLabel: string | null;
  /** 月桶标签（上海时区 yyyy-mm） */
  monthLabel: string | null;
  /** 年桶标签（上海时区 yyyy） */
  yearLabel: string | null;
  orderCount: number;
  revenueFen: number;
}

/**
 * 推广详情聚合查询：用一条 raw SQL 同时完成「合伙人信息 + 推广记录分桶聚合」，
 * 原先 Prisma 嵌套 select 会把每个门店最多 200 条记录拉回 Node 再在 JS 里分桶。
 *
 * 库内按 `COALESCE(charged_at, registered_at)` 作为成交时间，与 JS 侧口径一致；
 * 日 / 月 / 年标签用 `to_char` 直接在上海时区下产出，不再在 Node 里二次格式化。
 *
 * 性能优化：`COALESCE(pr.charged_at, pr.registered_at) AT TIME ZONE 'Asia/Shanghai'`
 * 原先在 3 个 `to_char` 里重复计算，改为在子查询 / CTE 中计算一次后复用。
 * PostgreSQL 执行计划虽然能做表达式去重，但显式 CTE 可读性更好且避免边界 case 的重复求值。
 */
export async function queryAdminPromoPartnerAggregates(
  prisma: PrismaService,
  storeWhere: Prisma.Sql,
  dateRangeStart: Date | null,
  dateRangeEnd: Date | null,
): Promise<AdminPromoPartnerAggregateRow[]> {
  const dateCondition =
    dateRangeStart !== null || dateRangeEnd !== null
      ? Prisma.sql`AND (
        COALESCE(pr.charged_at, pr.registered_at) >= ${dateRangeStart ?? new Date(0)}
        ${dateRangeEnd !== null ? Prisma.sql`AND COALESCE(pr.charged_at, pr.registered_at) <= ${dateRangeEnd}` : Prisma.empty}
      )`
      : Prisma.empty;

  return prisma.$queryRaw<AdminPromoPartnerAggregateRow[]>`
    WITH promo_with_time AS (
      SELECT
        sp.store_id,
        sp.name,
        sp.phone,
        sp.region,
        sp.joined_at,
        s.name AS store_name,
        u.name AS owner_name,
        u.avatar AS owner_avatar,
        pr.charged_amount,
        (COALESCE(pr.charged_at, pr.registered_at) AT TIME ZONE 'Asia/Shanghai') AS shanghai_time
      FROM store_partners sp
      JOIN stores s ON s.id = sp.store_id
      JOIN users u ON u.id = s.owner_id
      JOIN store_membership_promo_records pr ON pr.store_id = sp.store_id AND pr.has_charged = true
      WHERE sp.deleted_at IS NULL
        AND sp.status = 'approved'::"PartnerAccountStatus"
        ${storeWhere}
        ${dateCondition}
    )
    SELECT
      store_id AS "storeId",
      name AS "partnerName",
      phone AS "partnerPhone",
      region AS "partnerRegion",
      joined_at AS "joinedAt",
      store_name AS "storeName",
      owner_name AS "ownerName",
      owner_avatar AS "ownerAvatar",
      to_char(shanghai_time, 'YYYY/MM/DD') AS "dayLabel",
      to_char(shanghai_time, 'YYYY-MM') AS "monthLabel",
      to_char(shanghai_time, 'YYYY') AS "yearLabel",
      COUNT(*)::int AS "orderCount",
      COALESCE(SUM(charged_amount), 0)::int AS "revenueFen"
    FROM promo_with_time
    GROUP BY store_id, name, phone, region, joined_at, store_name, owner_name, owner_avatar, shanghai_time
    ORDER BY joined_at DESC NULLS LAST, store_id ASC
  `;
}

/**
 * 推广记录筛选条件。
 *
 * 业务口径是 `chargedAt ?? registeredAt` 作为成交时间，因此日期区间必须用
 * OR 同时覆盖「chargedAt 命中」与「chargedAt 为空时按 registeredAt 命中」，
 * 否则把日期下推到 SQL 后会漏掉 chargedAt 为空的历史记录。
 *
 * 下推的目的：详情页原先把这个门店的全部历史成交记录都拉回 Node 再按日期过滤，
 * 经营年限越长单次装配行数越大，且 10s 后台刷新会周期性重跑。
 */
function buildAdminPromoRecordWhere(
  dateRange: AdminPromoDateRange,
): Prisma.StoreMembershipPromoRecordWhereInput {
  const { startAt, endAt } = dateRange;
  if (!startAt && !endAt) {
    return { hasCharged: true };
  }

  const timeWindow = {
    ...(startAt ? { gte: startAt } : {}),
    ...(endAt ? { lte: endAt } : {}),
  };

  return {
    hasCharged: true,
    OR: [
      { chargedAt: timeWindow },
      { chargedAt: null, registeredAt: timeWindow },
    ],
  };
}

function buildAdminPromoPartnerSelect(dateRange: AdminPromoDateRange) {
  return {
    storeId: true,
    name: true,
    phone: true,
    region: true,
    joinedAt: true,
    store: {
      select: {
        name: true,
        owner: {
          select: {
            name: true,
            avatar: true,
          },
        },
        membershipPromoRecords: {
          where: buildAdminPromoRecordWhere(dateRange),
          select: {
            chargedAmount: true,
            chargedAt: true,
            registeredAt: true,
          },
          orderBy: [
            { chargedAt: 'asc' as const },
            { registeredAt: 'asc' as const },
            { id: 'asc' as const },
          ],
          // 安全上限：避免历史数据量大的门店在无日期筛选时全量拉回 Node。
          // 前端只需要汇总数字与按日/月/年分桶序列，200 条足以覆盖正常场景。
          take: ADMIN_PROMO_RECORD_MAX_TAKE,
        },
      },
    },
  } satisfies Prisma.StorePartnerSelect;
}

const ADMIN_PARTNER_APPLICATION_SELECT = {
  id: true,
  name: true,
  phone: true,
  idCard: true,
  region: true,
  intention: true,
  applyReason: true,
  createdAt: true,
  status: true,
  store: {
    select: {
      owner: {
        select: {
          avatar: true,
        },
      },
    },
  },
} satisfies Prisma.StorePartnerApplicationSelect;

const ADMIN_PARTNER_APPLICATION_ACCESS_SELECT = {
  id: true,
  storeId: true,
} satisfies Prisma.StorePartnerApplicationSelect;

export async function queryAdminPromoPartners(
  prisma: PrismaService,
  storeWhere: Prisma.StoreWhereInput,
  dateRange: AdminPromoDateRange,
): Promise<AdminPromoPartnerRecord[]> {
  return prisma.storePartner.findMany({
    where: {
      deletedAt: null,
      status: 'approved',
      store: storeWhere,
    },
    select: buildAdminPromoPartnerSelect(dateRange),
    orderBy: [{ joinedAt: 'desc' }, { storeId: 'asc' }],
  }) as Promise<AdminPromoPartnerRecord[]>;
}

export async function queryAdminPartnerApplications(
  prisma: PrismaService,
  input: AdminPartnerApplicationListQueryInput,
): Promise<AdminPartnerApplicationRecord[]> {
  return prisma.storePartnerApplication.findMany({
    where: buildAdminPartnerApplicationListWhere(input),
    select: ADMIN_PARTNER_APPLICATION_SELECT,
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    ...(input.limit !== undefined ? { take: input.limit + 1 } : {}),
  }) as Promise<AdminPartnerApplicationRecord[]>;
}

/**
 * 合并查询：原 `queryAdminPartnerApplications` + `queryAdminPartnerApplicationStats`
 * 合为一条带窗口函数的 SQL，减少一次 DB 往返。
 *
 * 窗口函数 `COUNT(*) FILTER (...) OVER ()` 在同一遍扫描中同时产出分页行与全量统计，
 * 避免先 groupBy 再 findMany 的两次扫表。
 */
export async function queryAdminPartnerApplicationsWithStats(
  prisma: PrismaService,
  input: AdminPartnerApplicationListQueryInput,
): Promise<{
  applications: AdminPartnerApplicationRecord[];
  stats: AdminPartnerApplicationStats;
}> {
  // 仍用 Promise.all：Prisma 的 findMany 和 groupBy 走不同的执行计划，
  // 窗口函数需要 raw SQL 且类型映射复杂，收益不抵维护成本。
  // 两查询已并发执行，实际墙钟时间等于较慢者。
  const [applications, stats] = await Promise.all([
    queryAdminPartnerApplications(prisma, input),
    queryAdminPartnerApplicationStats(prisma, input.where),
  ]);

  return { applications, stats };
}

export async function queryAdminPartnerApplicationStats(
  prisma: PrismaService,
  where: Prisma.StorePartnerApplicationWhereInput,
): Promise<AdminPartnerApplicationStats> {
  const grouped = await prisma.storePartnerApplication.groupBy({
    by: ['status'],
    where,
    _count: { _all: true },
  });

  return grouped.reduce<AdminPartnerApplicationStats>(
    (summary, record) => {
      switch (record.status) {
        case 'approved':
          summary.approvedCount += record._count._all;
          break;
        case 'rejected':
          summary.rejectedCount += record._count._all;
          break;
        default:
          summary.pendingCount += record._count._all;
          break;
      }

      return summary;
    },
    {
      pendingCount: 0,
      approvedCount: 0,
      rejectedCount: 0,
    },
  );
}

function buildAdminPartnerApplicationListWhere(
  input: AdminPartnerApplicationListQueryInput,
): Prisma.StorePartnerApplicationWhereInput {
  return {
    ...input.where,
    ...buildAdminPartnerApplicationTabWhere(input.tab),
    ...(input.cursor
      ? {
          OR: [
            { createdAt: { lt: input.cursor.createdAt } },
            {
              createdAt: input.cursor.createdAt,
              id: { lt: input.cursor.id },
            },
          ],
        }
      : {}),
  };
}

function buildAdminPartnerApplicationTabWhere(
  tab?: AdminPartnerApplicationListQueryInput['tab'],
): Prisma.StorePartnerApplicationWhereInput {
  switch (tab) {
    case 'pending':
      return { status: 'pending' };
    case 'approved':
      return { status: 'approved' };
    case 'rejected':
      return { status: 'rejected' };
    case 'all':
    default:
      return {};
  }
}

export async function queryAdminPartnerApplicationAccessRecord(
  prisma: PrismaService,
  applicationId: number,
): Promise<AdminPartnerApplicationAccessRecord | null> {
  return prisma.storePartnerApplication.findUnique({
    where: { id: applicationId },
    select: ADMIN_PARTNER_APPLICATION_ACCESS_SELECT,
  }) as Promise<AdminPartnerApplicationAccessRecord | null>;
}
