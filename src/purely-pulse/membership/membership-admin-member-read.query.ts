import { Prisma } from '@prisma/client';
import type { PrismaExecutor } from '../../purely-profit/member/platform-membership/platform-membership.types';
import { isMissingMetricsTableError } from './membership-admin-member-page.filters';
import {
  isMissingSubAccountQuotaSchemaError,
  type LegacyPulseAdminMembershipProfileRecord,
  type PulseAdminMembershipProfileListRecord,
} from './membership-admin-query.helper';
import type {
  PulseAdminMembershipOrderRecord,
  PulseAdminMembershipProfileRecord,
} from './membership.types';

/**
 * 会员读模型的取数层：只负责「把库里的行捞出来」，不做任何金额 / 展示口径的折算。
 *
 * 所有函数都以 `prisma` 为首参（事务 / 直连均可），便于在 service 里自由并发编排。
 */

// ─── 合并快照 ─────────────────────────────────────────────────────────────

/**
 * 会员详情「单行快照」合并查询的返回结构。
 *
 * 把原先需要 5 个独立查询（store / profile / banReason / metrics / partner）
 * 的单行数据合并为一次 `LATERAL JOIN` SQL，减少 DB 往返。
 *
 * ⚠️ 下方原先的独立查询函数（`fetchAdminMemberStore` / `fetchAdminPaidOrderTotals` /
 * `fetchAdminApprovedPartner` / `fetchAdminApprovedPartners` / `fetchAdminMembershipProfiles`）
 * 已被合并快照或库内分页替代，不再保留。
 */
export interface AdminMemberSnapshotRow {
  // store + owner
  storeId: number;
  storeName: string;
  contactPhone: string | null;
  storeCreatedAt: Date;
  storeUpdatedAt: Date;
  storeDeletedAt: Date | null;
  ownerEmail: string;
  ownerName: string | null;
  ownerRealName: string | null;
  ownerAvatar: string | null;
  ownerWechatPhone: string | null;
  ownerLastActiveAt: Date | null;
  // membership profile
  profileStoreId: number | null;
  profileCurrentPlanId: string | null;
  profilePreviousPlanId: string | null;
  profileStartsAt: Date | null;
  profileExpiresAt: Date | null;
  profileTotalPoints: number;
  profileAvailablePoints: number;
  profileSubAccountQuota: number | null;
  profilePulseSubAccountQuota: number | null;
  // ban state
  banReason: string | null;
  // metrics
  rechargeCount: number;
  rechargedAmountFen: number;
  adminGrantCount: number;
  // partner
  partnerId: number | null;
  partnerStatus: string | null;
  partnerBeanBalance: number | null;
  partnerTotalEarnedBeans: number | null;
  partnerTotalWithdrawnBeans: number | null;
}

/**
 * 一次查询拿回门店 + owner + 档案 + 封禁状态 + 累计指标 + 合伙人快照。
 *
 * 把原先 5 个独立查询（`fetchAdminMemberStore` + `fetchAdminMembershipProfile` +
 * `getAdminMemberBanReason` + `fetchAdminPaidOrderTotals` + `fetchAdminApprovedPartner`）
 * 合并为一条 SQL，减少详情页首次 miss 时的 DB 连接数。
 *
 * 返回 null 表示门店不存在。所有 LEFT JOIN 的缺失列返回 null，
 * 由调用方做 `?? 0` / `?? null` 兜底。
 *
 * 容错：`pulse_member_states` / `store_member_metrics` 表尚未迁移落地时
 * （迁移 `20261205140000` / `20261205150000` 未执行），回退到不含这两张表的
 * 查询，封禁状态返回 NULL、累计指标返回 0，保证详情页不因 schema 时序问题 500。
 */
export async function fetchAdminMemberSnapshot(
  prisma: PrismaExecutor,
  storeId: number,
): Promise<AdminMemberSnapshotRow | null> {
  const baseSelect = Prisma.sql`
    SELECT
      s.id AS "storeId",
      s.name AS "storeName",
      s.contact_phone AS "contactPhone",
      s.created_at AS "storeCreatedAt",
      s.updated_at AS "storeUpdatedAt",
      s.deleted_at AS "storeDeletedAt",
      u.email AS "ownerEmail",
      u.name AS "ownerName",
      u.real_name AS "ownerRealName",
      u.avatar AS "ownerAvatar",
      u.wechat_phone AS "ownerWechatPhone",
      u.last_active_at AS "ownerLastActiveAt",
      p.store_id AS "profileStoreId",
      p.current_plan_id AS "profileCurrentPlanId",
      p.previous_plan_id AS "profilePreviousPlanId",
      p.starts_at AS "profileStartsAt",
      p.expires_at AS "profileExpiresAt",
      COALESCE(p.total_points, 0) AS "profileTotalPoints",
      COALESCE(p.available_points, 0) AS "profileAvailablePoints",
      p.sub_account_quota AS "profileSubAccountQuota",
      p.pulse_sub_account_quota AS "profilePulseSubAccountQuota",
      st.ban_reason AS "banReason",
      COALESCE(m.recharge_count, 0) AS "rechargeCount",
      COALESCE(m.recharged_amount_fen, 0) AS "rechargedAmountFen",
      COALESCE(m.admin_grant_count, 0) AS "adminGrantCount",
      pt.id AS "partnerId",
      pt.status::text AS "partnerStatus",
      pt.bean_balance AS "partnerBeanBalance",
      pt.total_earned_beans AS "partnerTotalEarnedBeans",
      pt.total_withdrawn_beans AS "partnerTotalWithdrawnBeans"
  `;

  const fromClause = Prisma.sql`
    FROM stores s
    JOIN users u ON u.id = s.owner_id
    LEFT JOIN store_membership_profiles p ON p.store_id = s.id
    LEFT JOIN pulse_member_states st ON st.store_id = s.id
    LEFT JOIN store_member_metrics m ON m.store_id = s.id
    LEFT JOIN LATERAL (
      SELECT sp.id, sp.status, sp.bean_balance, sp.total_earned_beans, sp.total_withdrawn_beans
      FROM store_partners sp
      WHERE sp.store_id = s.id AND sp.deleted_at IS NULL AND sp.status = 'approved'
      ORDER BY sp.reviewed_at DESC NULLS LAST, sp.joined_at DESC NULLS LAST, sp.id DESC
      LIMIT 1
    ) pt ON TRUE
    WHERE s.id = ${storeId}
  `;

  const fromClauseLegacy = Prisma.sql`
    FROM stores s
    JOIN users u ON u.id = s.owner_id
    LEFT JOIN store_membership_profiles p ON p.store_id = s.id
    LEFT JOIN LATERAL (
      SELECT sp.id, sp.status, sp.bean_balance, sp.total_earned_beans, sp.total_withdrawn_beans
      FROM store_partners sp
      WHERE sp.store_id = s.id AND sp.deleted_at IS NULL AND sp.status = 'approved'
      ORDER BY sp.reviewed_at DESC NULLS LAST, sp.joined_at DESC NULLS LAST, sp.id DESC
      LIMIT 1
    ) pt ON TRUE
    WHERE s.id = ${storeId}
  `;

  let rows: AdminMemberSnapshotRow[];
  try {
    rows = await prisma.$queryRaw<AdminMemberSnapshotRow[]>`
      ${baseSelect}
      ${fromClause}
    `;
  } catch (error: unknown) {
    if (!isMissingMetricsTableError(error)) {
      throw error;
    }
    // 回退：不含 pulse_member_states / store_member_metrics
    // banReason = NULL, rechargeCount/rechargedAmountFen/adminGrantCount = 0
    rows = await prisma.$queryRaw<AdminMemberSnapshotRow[]>`
      SELECT
        s.id AS "storeId",
        s.name AS "storeName",
        s.contact_phone AS "contactPhone",
        s.created_at AS "storeCreatedAt",
        s.updated_at AS "storeUpdatedAt",
        s.deleted_at AS "storeDeletedAt",
        u.email AS "ownerEmail",
        u.name AS "ownerName",
        u.real_name AS "ownerRealName",
        u.avatar AS "ownerAvatar",
        u.wechat_phone AS "ownerWechatPhone",
        u.last_active_at AS "ownerLastActiveAt",
        p.store_id AS "profileStoreId",
        p.current_plan_id AS "profileCurrentPlanId",
        p.previous_plan_id AS "profilePreviousPlanId",
        p.starts_at AS "profileStartsAt",
        p.expires_at AS "profileExpiresAt",
        COALESCE(p.total_points, 0) AS "profileTotalPoints",
        COALESCE(p.available_points, 0) AS "profileAvailablePoints",
        p.sub_account_quota AS "profileSubAccountQuota",
        p.pulse_sub_account_quota AS "profilePulseSubAccountQuota",
        NULL::text AS "banReason",
        0 AS "rechargeCount",
        0 AS "rechargedAmountFen",
        0 AS "adminGrantCount",
        pt.id AS "partnerId",
        pt.status::text AS "partnerStatus",
        pt.bean_balance AS "partnerBeanBalance",
        pt.total_earned_beans AS "partnerTotalEarnedBeans",
        pt.total_withdrawn_beans AS "partnerTotalWithdrawnBeans"
      ${fromClauseLegacy}
    `;
  }

  return rows[0] ?? null;
}

// `ADMIN_MEMBER_STORE_SELECT` 已随 `fetchAdminMemberStore` 一起移除（合并快照替代）

/** 子账号额度两列（sub_account_quota / pulse_sub_account_quota）尚未迁移时的字段集。 */
const LEGACY_ADMIN_MEMBERSHIP_PROFILE_SELECT = {
  currentPlanId: true,
  previousPlanId: true,
  startsAt: true,
  expiresAt: true,
  totalPoints: true,
  availablePoints: true,
} as const;

const ADMIN_MEMBERSHIP_PROFILE_SELECT = {
  ...LEGACY_ADMIN_MEMBERSHIP_PROFILE_SELECT,
  subAccountQuota: true,
  pulseSubAccountQuota: true,
} as const;

/** 子账号额度列缺失时的告警文案（统一在此，调用方只决定怎么记）。 */
const SUB_ACCOUNT_QUOTA_SCHEMA_FALLBACK_MESSAGES = {
  profile:
    '[pulse-membership-admin] store_membership_profiles.sub_account_quota schema not ready, fallback to legacy profile query',
  profileList:
    '[pulse-membership-admin] store_membership_profiles.sub_account_quota schema not ready, fallback to legacy profile list query',
} as const;

// ─── Membership profiles ────────────────────────────────────────────────────

/**
 * 单个门店的会员档案。
 *
 * 子账号额度两列是后加的：迁移未落地时 Prisma 会抛「列不存在」，
 * 此时回落成不含这两列的查询并把额度当成 0，保证读路径不被 schema 时序卡死。
 */
export async function fetchAdminMembershipProfile(
  prisma: PrismaExecutor,
  storeId: number,
  onLegacyFallback?: (message: string) => void,
): Promise<PulseAdminMembershipProfileRecord | null> {
  try {
    return await prisma.storeMembershipProfile.findUnique({
      where: { storeId },
      select: ADMIN_MEMBERSHIP_PROFILE_SELECT,
    });
  } catch (error: unknown) {
    if (!isMissingSubAccountQuotaSchemaError(error)) {
      throw error;
    }

    onLegacyFallback?.(SUB_ACCOUNT_QUOTA_SCHEMA_FALLBACK_MESSAGES.profile);

    const profile = await prisma.storeMembershipProfile.findUnique({
      where: { storeId },
      select: LEGACY_ADMIN_MEMBERSHIP_PROFILE_SELECT,
    });

    return profile
      ? {
          ...profile,
          subAccountQuota: 0,
          pulseSubAccountQuota: null,
        }
      : null;
  }
}

/** 批量版：与 `fetchAdminMembershipProfile` 同一套 schema 兼容策略。 */
export async function fetchAdminMembershipProfiles(
  prisma: PrismaExecutor,
  storeIds: number[],
  onLegacyFallback?: (message: string) => void,
): Promise<PulseAdminMembershipProfileListRecord[]> {
  try {
    return await prisma.storeMembershipProfile.findMany({
      where: { storeId: { in: storeIds } },
      select: { ...ADMIN_MEMBERSHIP_PROFILE_SELECT, storeId: true } as const,
    });
  } catch (error: unknown) {
    if (!isMissingSubAccountQuotaSchemaError(error)) {
      throw error;
    }

    onLegacyFallback?.(SUB_ACCOUNT_QUOTA_SCHEMA_FALLBACK_MESSAGES.profileList);

    const profiles = await prisma.storeMembershipProfile.findMany({
      where: { storeId: { in: storeIds } },
      select: {
        ...LEGACY_ADMIN_MEMBERSHIP_PROFILE_SELECT,
        storeId: true,
      } as const,
    });

    return profiles.map(
      (profile): PulseAdminMembershipProfileListRecord => ({
        ...(profile as LegacyPulseAdminMembershipProfileRecord & {
          storeId: number;
        }),
        subAccountQuota: 0,
        pulseSubAccountQuota: null,
      }),
    );
  }
}

// ─── Orders / partners ──────────────────────────────────────────────────────

/**
 * 会员订单（含后台设置记录）。
 *
 * 取出 `paymentChannel` 后交给 builder 按渠道拆成两组：
 * - wechat：商家端充值 → 「充值记录」
 * - admin / gift：管理端设置会员等级 → 「设置会员等级记录」（gift 显示「赠送」）
 */
export async function fetchAdminPaidOrders(
  prisma: PrismaExecutor,
  storeId: number,
  limit: number,
): Promise<PulseAdminMembershipOrderRecord[]> {
  return prisma.storeMembershipOrder.findMany({
    where: { storeId, status: 'paid' },
    select: {
      id: true,
      planId: true,
      planName: true,
      amount: true,
      paymentChannel: true,
      createdAt: true,
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: limit,
  });
}

export async function countAdminPromoRecords(
  prisma: PrismaExecutor,
  storeId: number,
): Promise<number> {
  return prisma.storeMembershipPromoRecord.count({
    where: { storeId },
  });
}
