import { Prisma } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import { ensureMembershipPlanDurationsFresh } from '../../purely-profit/member/platform-membership/membership-expiry.utils';
import {
  MEMBER_COUNT_LATERAL,
  MEMBER_PAGE_FROM,
  MEMBER_PAGE_FROM_LEGACY,
  buildOrderBy,
  buildOrderByLegacy,
  buildStatusExpression,
  buildWhere,
  buildWhereLegacy,
  isMissingMetricsTableError,
} from './membership-admin-member-page.filters';
import type {
  PulseAdminMemberListStatsRow,
  PulseAdminMemberPageFilters,
  PulseAdminMemberPageRow,
} from './membership-admin-member-page.types';

/**
 * 会员列表的库内分页取数层。
 *
 * 为什么换成 SQL：原实现先把可见门店（开发者视角 = 全平台）连同档案 / 合伙人 /
 * 订单聚合全部拉回内存，再在 Node 里过滤、排序、切片，扫描量随门店总数线性增长；
 * 而且封禁状态只存 Redis，「按状态筛选」根本没法下推。
 *
 * 现在：
 * - 封禁状态落到 `pulse_member_states`（Redis 不再是唯一来源）；
 * - 累计指标读 `store_member_metrics`（物化值，不再聚合全历史订单）；
 * - 关键词 / 等级 / 状态 / 到期 / 合伙人 / 排序 / 分页全部下推，单页只扫 pageSize 行。
 *
 * 条件与表达式集中在 `membership-admin-member-page.filters`（含与 TS 口径的对照说明）。
 *
 * 容错：`pulse_member_states` 和 `store_member_metrics` 是后加的表（迁移
 * `20261205140000` / `20261205150000`）。在迁移未落地的环境里，引用这两张表的
 * raw SQL 会报 `42P01`。每个查询函数都用 try-catch 检测该错误并回退到
 * 不含这两张表的 SQL，保证会员列表不因 schema 时序问题 500 崩溃。
 */

/**
 * `pulse_member_states` / `store_member_metrics` 不存在时的回退 SELECT 片段。
 *
 * 回退后：banReason 恒 NULL（封禁状态走 Redis 兜底），
 * 累计指标按 0 处理。
 */
const LEGACY_METRICS_SELECT = Prisma.sql`
      NULL::text AS "banReason",
      0 AS "rechargeCount",
      0 AS "rechargedAmountFen",
      NULL::timestamp AS "lastRechargedAt"`;

/** 正常路径的 metrics/states SELECT 片段。 */
const METRICS_SELECT = Prisma.sql`
      st.ban_reason AS "banReason",
      m.recharge_count AS "rechargeCount",
      m.recharged_amount_fen AS "rechargedAmountFen",
      m.last_recharged_at AS "lastRechargedAt"`;

/** 取一页会员列表，并用单独 COUNT 取回筛选后的总条数。 */
export async function loadAdminMemberPage(
  prisma: PrismaService,
  filters: PulseAdminMemberPageFilters,
  pagination: { page: number; pageSize: number },
  now: Date = new Date(),
): Promise<{ rows: PulseAdminMemberPageRow[]; total: number }> {
  if (filters.storeIds !== null && filters.storeIds.length === 0) {
    return { rows: [], total: 0 };
  }

  // SQL 到期推导使用 DB 套餐配置，执行前确保内存镜像已同步
  await ensureMembershipPlanDurationsFresh(prisma);

  const memberCountJoin =
    filters.sortBy === 'memberCount' ? MEMBER_COUNT_LATERAL : Prisma.empty;

  const baseSelect = Prisma.sql`
    SELECT
      s.id AS "storeId",
      s.name AS "storeName",
      s.contact_phone AS "contactPhone",
      s.created_at AS "createdAt",
      s.updated_at AS "updatedAt",
      u.email AS "ownerEmail",
      u.name AS "ownerName",
      u.real_name AS "ownerRealName",
      u.avatar AS "ownerAvatar",
      u.wechat_phone AS "ownerWechatPhone",
      u.last_active_at AS "ownerLastActiveAt",
      p.store_id AS "profileStoreId",
      p.current_plan_id AS "currentPlanId",
      p.previous_plan_id AS "previousPlanId",
      p.starts_at AS "startsAt",
      p.expires_at AS "expiresAt",
      p.total_points AS "totalPoints",
      p.available_points AS "availablePoints",
      p.sub_account_quota AS "subAccountQuota",
      p.pulse_sub_account_quota AS "pulseSubAccountQuota",
      pt.id AS "partnerId",
      pt.status::text AS "partnerStatus",
      pt.bean_balance AS "beanBalance",
      pt.total_earned_beans AS "totalEarnedBeans",
      pt.total_withdrawn_beans AS "totalWithdrawnBeans",
      ${METRICS_SELECT},
      (
        EXISTS (
          SELECT 1 FROM store_membership_price_override_audits a
          WHERE a.store_id = s.id
        )
        OR EXISTS (
          SELECT 1 FROM store_membership_locked_prices lp
          WHERE lp.store_id = s.id AND lp.renewal_price_override IS NOT NULL
        )
      ) AS "renewalPriceAdjusted"
  `;

  const queryTail = Prisma.sql`
    ${memberCountJoin}
    ${buildWhere(filters, now)}
    ${buildOrderBy(filters)}
    LIMIT ${pagination.pageSize}
    OFFSET ${(pagination.page - 1) * pagination.pageSize}
  `;

  const legacySelect = Prisma.sql`
    SELECT
      s.id AS "storeId",
      s.name AS "storeName",
      s.contact_phone AS "contactPhone",
      s.created_at AS "createdAt",
      s.updated_at AS "updatedAt",
      u.email AS "ownerEmail",
      u.name AS "ownerName",
      u.real_name AS "ownerRealName",
      u.avatar AS "ownerAvatar",
      u.wechat_phone AS "ownerWechatPhone",
      u.last_active_at AS "ownerLastActiveAt",
      p.store_id AS "profileStoreId",
      p.current_plan_id AS "currentPlanId",
      p.previous_plan_id AS "previousPlanId",
      p.starts_at AS "startsAt",
      p.expires_at AS "expiresAt",
      p.total_points AS "totalPoints",
      p.available_points AS "availablePoints",
      p.sub_account_quota AS "subAccountQuota",
      p.pulse_sub_account_quota AS "pulseSubAccountQuota",
      pt.id AS "partnerId",
      pt.status::text AS "partnerStatus",
      pt.bean_balance AS "beanBalance",
      pt.total_earned_beans AS "totalEarnedBeans",
      pt.total_withdrawn_beans AS "totalWithdrawnBeans",
      ${LEGACY_METRICS_SELECT},
      (
        EXISTS (
          SELECT 1 FROM store_membership_price_override_audits a
          WHERE a.store_id = s.id
        )
        OR EXISTS (
          SELECT 1 FROM store_membership_locked_prices lp
          WHERE lp.store_id = s.id AND lp.renewal_price_override IS NOT NULL
        )
      ) AS "renewalPriceAdjusted"
  `;

  const legacyQueryTail = Prisma.sql`
    ${memberCountJoin}
    ${buildWhereLegacy(filters, now)}
    ${buildOrderByLegacy(filters)}
    LIMIT ${pagination.pageSize}
    OFFSET ${(pagination.page - 1) * pagination.pageSize}
  `;

  // 列表与总条数并发执行：
  // 原用 `COUNT(*) OVER ()` 窗口函数会在同一遍扫描中物化全部匹配行再聚合，
  // 当匹配集较大时（开发者视角全平台门店），窗口聚合的排序/哈希开销不可忽略。
  // 拆为独立的 COUNT 查询后，PostgreSQL 可以用 index-only scan 快速计数，
  // 列表查询也不再附带窗口聚合节点，执行计划更精简。
  const [rows, total] = await Promise.all([
    (async () => {
      try {
        return await prisma.$queryRaw<PulseAdminMemberPageRow[]>`
          ${baseSelect}
          ${MEMBER_PAGE_FROM}
          ${queryTail}
        `;
      } catch (error: unknown) {
        if (!isMissingMetricsTableError(error)) {
          throw error;
        }
        // 回退：不含 pulse_member_states / store_member_metrics
        return prisma.$queryRaw<PulseAdminMemberPageRow[]>`
          ${legacySelect}
          ${MEMBER_PAGE_FROM_LEGACY}
          ${legacyQueryTail}
        `;
      }
    })(),
    loadAdminMemberCount(prisma, filters, now),
  ]);

  return { rows, total };
}

/** 与分页同条件的总数（仅在页码越界时调用）。 */
async function loadAdminMemberCount(
  prisma: PrismaService,
  filters: PulseAdminMemberPageFilters,
  now: Date,
): Promise<number> {
  const where = buildWhere(filters, now);
  const whereLegacy = buildWhereLegacy(filters, now);

  try {
    const rows = await prisma.$queryRaw<Array<{ total: bigint | number }>>`
      SELECT COUNT(*) AS total
      ${MEMBER_PAGE_FROM}
      ${where}
    `;
    return Number(rows[0]?.total ?? 0);
  } catch (error: unknown) {
    if (!isMissingMetricsTableError(error)) {
      throw error;
    }
    const rows = await prisma.$queryRaw<Array<{ total: bigint | number }>>`
      SELECT COUNT(*) AS total
      ${MEMBER_PAGE_FROM_LEGACY}
      ${whereLegacy}
    `;
    return Number(rows[0]?.total ?? 0);
  }
}

/**
 * 统计概览：按同一筛选条件对**完整结果集**（不受分页影响）计数。
 *
 * 口径与列表 DTO 一致：状态用同一表达式派生，因此 `activeCount + inactiveCount +
 * bannedCount = totalCount` 恒成立。
 */
export async function loadAdminMemberListStats(
  prisma: PrismaService,
  filters: PulseAdminMemberPageFilters,
  now: Date = new Date(),
): Promise<{
  totalCount: number;
  activeCount: number;
  inactiveCount: number;
  bannedCount: number;
  partnerCount: number;
}> {
  if (filters.storeIds !== null && filters.storeIds.length === 0) {
    return {
      totalCount: 0,
      activeCount: 0,
      inactiveCount: 0,
      bannedCount: 0,
      partnerCount: 0,
    };
  }

  await ensureMembershipPlanDurationsFresh(prisma);

  const statusExpression = buildStatusExpression(now);
  const where = buildWhere(filters, now);
  const whereLegacy = buildWhereLegacy(filters, now);

  let rows: PulseAdminMemberListStatsRow[];
  try {
    rows = await prisma.$queryRaw<PulseAdminMemberListStatsRow[]>`
      SELECT
        COUNT(*) AS "totalCount",
        COUNT(*) FILTER (WHERE ${statusExpression} = 'active') AS "activeCount",
        COUNT(*) FILTER (WHERE ${statusExpression} = 'inactive') AS "inactiveCount",
        COUNT(*) FILTER (WHERE ${statusExpression} = 'banned') AS "bannedCount",
        COUNT(*) FILTER (WHERE pt.id IS NOT NULL) AS "partnerCount"
      ${MEMBER_PAGE_FROM}
      ${where}
    `;
  } catch (error: unknown) {
    if (!isMissingMetricsTableError(error)) {
      throw error;
    }
    // 回退：封禁状态不在 SQL 里判定，bannedCount 恒为 0
    rows = await prisma.$queryRaw<PulseAdminMemberListStatsRow[]>`
      SELECT
        COUNT(*) AS "totalCount",
        COUNT(*) AS "activeCount",
        0::bigint AS "bannedCount",
        0::bigint AS "inactiveCount",
        COUNT(*) FILTER (WHERE pt.id IS NOT NULL) AS "partnerCount"
      ${MEMBER_PAGE_FROM_LEGACY}
      ${whereLegacy}
    `;
  }

  const row = rows[0];
  return {
    totalCount: Number(row?.totalCount ?? 0),
    activeCount: Number(row?.activeCount ?? 0),
    inactiveCount: Number(row?.inactiveCount ?? 0),
    bannedCount: Number(row?.bannedCount ?? 0),
    partnerCount: Number(row?.partnerCount ?? 0),
  };
}
