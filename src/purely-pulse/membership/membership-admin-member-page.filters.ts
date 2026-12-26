import { Prisma } from '@prisma/client';
import { resolveDerivedPlanValidDays } from '../../purely-profit/member/platform-membership/membership-expiry.utils';
import { buildContainsPattern } from '../../shared/like.utils';
import type {
  PulseMemberFilterLevelValue,
  PulseMemberFilterStatusValue,
} from './dto/pulse-membership-admin-members.constants';
import type { PulseAdminMemberPageFilters } from './membership-admin-member-page.types';

/**
 * 会员列表查询条件的 SQL 片段。
 *
 * ⚠️ 状态与等级表达式必须与 TS 侧同口径，改动任一侧都要同步：
 * - 状态：`resolveAdminMemberStatus` + `isPulseMemberActive` → `resolveMembershipLevel`；
 * - 等级：`toPulseMemberLevel`；
 * - 到期推导的套餐天数直接取 `resolveDerivedPlanValidDays`（历史 AGES 的 yearly
 *   固定 730 天、其余读取 DB 套餐配置的内存镜像），不在 SQL 里硬编码；
 *   历史 AGES（yearly + 无 expiresAt）按 730 天推导。
 */

const DAY_MS = 86_400_000;

/**
 * 「当前会员是否生效」的条件（等价 `resolveMembershipLevel(...) !== 'free'`）。
 *
 * 逐条对应 `resolveMembershipLevel`：
 * 1. 有 `expiresAt` 且未过期（任何档位都按实列到期，含 AGES / lifetime）；
 * 2. 无 `expiresAt` 但有 `startsAt`：按套餐有效天数推导到期时间后仍未过期
 *    （历史 AGES 按 730 天推导）。
 * 其余情况（无 plan / 无 expiresAt 且无 startsAt / 推导已过期）一律 free ——
 * 不再存在「永不过期」分支，AGES 只是历史名称为永久，实际与其他档位同样到期。
 */
function buildActiveProfileCondition(now: Date): Prisma.Sql {
  const derivedByPlan: Prisma.Sql[] = (
    ['monthly', 'quarterly', 'yearly', 'lifetime'] as const
  ).map((planId) => {
    const days = resolveDerivedPlanValidDays(planId) ?? 0;
    return Prisma.sql`(p.current_plan_id = ${planId}
      AND p.expires_at IS NULL
      AND p.starts_at IS NOT NULL
      AND p.starts_at + (${days} * interval '1 day') > ${now})`;
  });

  return Prisma.sql`(
    (p.current_plan_id IS NOT NULL AND p.expires_at IS NOT NULL AND p.expires_at > ${now})
    OR ${Prisma.join(derivedByPlan, ' OR ')}
  )`;
}

/** 会员状态表达式：banned > active > inactive（deletedAt 已在范围条件里排除）。 */
export function buildStatusExpression(now: Date): Prisma.Sql {
  return Prisma.sql`(
    CASE
      WHEN st.ban_reason IS NOT NULL THEN 'banned'
      WHEN ${buildActiveProfileCondition(now)} THEN 'active'
      ELSE 'inactive'
    END
  )`;
}

/**
 * Legacy 状态表达式（不含 `pulse_member_states`）：无封禁状态判定，
 * 退化为 active / inactive 二分。仅在迁移未落地时回退使用。
 */
export function buildStatusExpressionLegacy(now: Date): Prisma.Sql {
  return Prisma.sql`(
    CASE
      WHEN ${buildActiveProfileCondition(now)} THEN 'active'
      ELSE 'inactive'
    END
  )`;
}

/** 可见范围：门店归属 / 软删 / 开发者测试门店排除（并入 FROM 之后的 WHERE）。 */
function buildScopeCondition(filters: PulseAdminMemberPageFilters): Prisma.Sql {
  const conditions: Prisma.Sql[] = [Prisma.sql`s.deleted_at IS NULL`];

  if (filters.storeIds !== null) {
    conditions.push(Prisma.sql`s.id IN (${Prisma.join(filters.storeIds)})`);
  } else if (filters.excludedOwnerEmails.length > 0) {
    conditions.push(
      Prisma.sql`u.email NOT IN (${Prisma.join(filters.excludedOwnerEmails)})`,
    );
  }

  return Prisma.join(conditions, ' AND ');
}

/**
 * 关键词：展示名（realName → name → 门店名）或手机号（门店联系电话 →
 * 微信手机号 → 占位邮箱解析出的手机号），与列表展示字段同口径。
 */
function buildKeywordCondition(keyword?: string): Prisma.Sql {
  const pattern = buildContainsPattern(keyword?.trim().toLowerCase());
  if (!pattern) {
    return Prisma.empty;
  }

  const displayName = Prisma.sql`lower(COALESCE(u.real_name, u.name, s.name))`;
  const phone = Prisma.sql`lower(COALESCE(
    NULLIF(btrim(s.contact_phone), ''),
    NULLIF(btrim(u.wechat_phone), ''),
    COALESCE(
      substring(lower(u.email) from 'phone_([0-9]{11})@purelyprofit[.]local$'),
      ''
    )
  ))`;

  return Prisma.sql`AND (
    ${displayName} LIKE ${pattern} ESCAPE '\\'
    OR ${phone} LIKE ${pattern} ESCAPE '\\'
  )`;
}

/** 等级筛选（与 `buildAdminMemberLevelStoreWhere` 同口径）。 */
function buildLevelCondition(level?: PulseMemberFilterLevelValue): Prisma.Sql {
  switch (level) {
    case 'free':
      return Prisma.sql`AND (p.current_plan_id IS NULL)`;
    case 'monthly':
      return Prisma.sql`AND p.current_plan_id = 'monthly'`;
    case 'quarterly':
      return Prisma.sql`AND p.current_plan_id = 'quarterly'`;
    case 'annual':
      return Prisma.sql`AND p.current_plan_id = 'yearly' AND p.expires_at IS NOT NULL`;
    case 'lifetime':
      return Prisma.sql`AND (
        p.current_plan_id = 'lifetime'
        OR (p.current_plan_id = 'yearly' AND p.expires_at IS NULL)
      )`;
    default:
      return Prisma.empty;
  }
}

/** 状态筛选（直接复用状态表达式，保证「筛出来的」与「显示的」完全一致）。 */
function buildStatusCondition(
  status: PulseMemberFilterStatusValue | undefined,
  now: Date,
): Prisma.Sql {
  if (!status || status === 'all') {
    return Prisma.empty;
  }

  return Prisma.sql`AND ${buildStatusExpression(now)} = ${status}`;
}

/**
 * Legacy WHERE 构建器：不引用 `st.ban_reason` / `m.total_revenue_fen`，
 * 状态筛选退化（banned 不可筛），仅在迁移未落地时回退使用。
 */
export function buildWhereLegacy(
  filters: PulseAdminMemberPageFilters,
  now: Date,
): Prisma.Sql {
  const statusCondition: Prisma.Sql = (() => {
    if (!filters.status || filters.status === 'all') {
      return Prisma.empty;
    }
    if (filters.status === 'banned') {
      // legacy 模式下没有封禁表，banned 筛选结果恒为空
      return Prisma.sql`AND false`;
    }
    return Prisma.sql`AND ${buildStatusExpressionLegacy(now)} = ${filters.status}`;
  })();

  return Prisma.sql`WHERE ${buildScopeCondition(filters)}
    ${buildKeywordCondition(filters.keyword)}
    ${buildLevelCondition(filters.level)}
    ${statusCondition}
    ${buildExpiryCondition(filters.expiry, now)}
    ${buildPartnerCondition(filters.partner)}`;
}

/** 到期筛选：所有「将要到期的付费会员」（含 AGES 的 lifetime），排除免费与未开通。 */
function buildExpiryCondition(
  expiry: string | undefined,
  now: Date,
): Prisma.Sql {
  if (!expiry || expiry === 'all') {
    return Prisma.empty;
  }

  const daysByExpiry: Record<string, number> = {
    '1m': 30,
    '3m': 90,
    '6m': 180,
    '1y': 365,
    '2y': 730,
  };
  const days = daysByExpiry[expiry];
  if (!days) {
    return Prisma.empty;
  }

  const threshold = new Date(now.getTime() + days * DAY_MS);
  // 与 buildActiveProfileCondition 同口径：覆盖实列 expiresAt（含 AGES 的 lifetime）
  // 以及 expiresAt 缺失时按 startsAt + 套餐天数推导出的到期时间
  const derived: Prisma.Sql[] = (
    ['monthly', 'quarterly', 'yearly', 'lifetime'] as const
  ).map((planId) => {
    const validDays = resolveDerivedPlanValidDays(planId) ?? 0;
    return Prisma.sql`(p.current_plan_id = ${planId}
        AND p.expires_at IS NULL
        AND p.starts_at IS NOT NULL
        AND p.starts_at + (${validDays} * interval '1 day') > ${now}
        AND p.starts_at + (${validDays} * interval '1 day') <= ${threshold})`;
  });

  return Prisma.sql`AND p.current_plan_id IS NOT NULL
    AND (
      (p.expires_at IS NOT NULL
        AND p.expires_at > ${now}
        AND p.expires_at <= ${threshold})
      OR ${Prisma.join(derived, ' OR ')}
    )`;
}

/** 合伙人筛选（已通过审核即算合伙人，与列表徽章同口径）。 */
function buildPartnerCondition(partner?: boolean): Prisma.Sql {
  if (partner !== true) {
    return Prisma.empty;
  }
  return Prisma.sql`AND pt.id IS NOT NULL`;
}

/** 排序：指标缺失按 0 处理，同值用门店 id 兜底保证翻页稳定。 */
export function buildOrderBy(filters: PulseAdminMemberPageFilters): Prisma.Sql {
  const direction = filters.sortOrder === 'asc' ? 'ASC' : 'DESC';
  const sortBy = filters.sortBy ?? 'default';
  if (sortBy === 'revenue') {
    return Prisma.sql`ORDER BY COALESCE(m.total_revenue_fen, 0) ${Prisma.raw(direction)}, s.id ASC`;
  }
  if (sortBy === 'memberCount') {
    return Prisma.sql`ORDER BY COALESCE(mc.member_count, 0) ${Prisma.raw(direction)}, s.id ASC`;
  }
  return Prisma.sql`ORDER BY s.id ASC`;
}

/**
 * Legacy 排序（不含 `store_member_metrics`）：revenue 排序退化为按门店 id，
 * 仅在迁移未落地时回退使用。
 */
export function buildOrderByLegacy(
  filters: PulseAdminMemberPageFilters,
): Prisma.Sql {
  const direction = filters.sortOrder === 'asc' ? 'ASC' : 'DESC';
  const sortBy = filters.sortBy ?? 'default';
  if (sortBy === 'memberCount') {
    return Prisma.sql`ORDER BY COALESCE(mc.member_count, 0) ${Prisma.raw(direction)}, s.id ASC`;
  }
  return Prisma.sql`ORDER BY s.id ASC`;
}

/**
 * 门店 / owner / 档案 / 合伙人 / 状态 / 指标的统一 FROM（含必要 LEFT JOIN）。
 *
 * `pulse_member_states` 和 `store_member_metrics` 是后加的表（迁移
 * `20261205140000` / `20261205150000`）。在迁移未落地的环境里，引用这两张表的
 * raw SQL 会报 `42P01`（relation does not exist）。调用方在捕获到该错误后
 * 可回退到 {@link MEMBER_PAGE_FROM_LEGACY}（不含这两张表），
 * 保证会员列表不因 schema 时序问题 500 崩溃。
 */
export const MEMBER_PAGE_FROM = Prisma.sql`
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
`;

/**
 * 不含 `pulse_member_states` / `store_member_metrics` 的 FROM（迁移未落地时回退用）。
 *
 * 回退后：封禁状态走 Redis 兜底（列表不显示 banned，但不会 500），
 * 累计指标按 0 处理。迁移落地后自动走 {@link MEMBER_PAGE_FROM}，无需改代码。
 */
export const MEMBER_PAGE_FROM_LEGACY = Prisma.sql`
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
`;

/**
 * 检测是否为 `store_member_metrics` / `pulse_member_states` 表不存在的错误。
 *
 * PostgreSQL error code 42P01 = undefined_table，Prisma 原生查询失败时
 * 会把 code 和 message 一起塞进 error.message。
 */
export function isMissingMetricsTableError(error: unknown): boolean {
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

/** 「按会员数排序」专用的门店会员数子查询（仅在需要时拼入 FROM）。 */
export const MEMBER_COUNT_LATERAL = Prisma.sql`
  LEFT JOIN LATERAL (
    SELECT COUNT(*) AS member_count
    FROM marketing_customers mc0
    WHERE mc0.store_id = s.id AND mc0.deleted_at IS NULL
  ) mc ON TRUE
`;

export function buildWhere(
  filters: PulseAdminMemberPageFilters,
  now: Date,
): Prisma.Sql {
  return Prisma.sql`WHERE ${buildScopeCondition(filters)}
    ${buildKeywordCondition(filters.keyword)}
    ${buildLevelCondition(filters.level)}
    ${buildStatusCondition(filters.status, now)}
    ${buildExpiryCondition(filters.expiry, now)}
    ${buildPartnerCondition(filters.partner)}`;
}
