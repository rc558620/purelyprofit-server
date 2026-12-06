// Pulse / 群发短信账户一览的取数层。
//
// 页面同时需要「门店主账号身份 + 短信账户余额」以及按余额健康度筛选，
// 而短信账户表刻意没有 Store 外键（账户按 storeId 惰性创建），Prisma 侧无法
// 关联过滤。原实现先把可见门店 id 查一遍、再查同一批门店的全字段、再把账户
// 全量拉回内存过滤分页——门店数增长后每次翻页都要扫全平台。
//
// 这里改成一条 SQL：`stores JOIN users LEFT JOIN store_sms_accounts`，
// 关键词 / 健康度 / 分页 / 总数全部下推，第二页只扫 pageSize 行。
// 展示口径（主账号昵称优先级、手机号回落链）与 `pulse-sms-account.helper.ts`
// 中的 `resolveAdminMemberDisplayName` / `resolveAdminMemberPhone` 保持一致。
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../../../prisma/prisma.service';
import { buildContainsPattern } from '../../../shared/like.utils';
import type { PulseAdminSmsHealthFilter } from './dto/pulse-sms.request.dto';

/**
 * 可见门店范围：
 * - `storeIds` 非 null：只在这些门店内查（普通商家的自有门店）；
 * - `storeIds` 为 null：开发者视角，全平台按 `excludedOwnerEmails` 排除测试门店。
 */
export interface PulseSmsAccountScope {
  storeIds: number[] | null;
  excludedOwnerEmails: string[];
  /** 余额预警阈值（分），决定 warning / healthy 的边界 */
  warningThresholdFen: number;
}

export interface PulseSmsAccountPageFilters extends PulseSmsAccountScope {
  keyword?: string;
  health?: PulseAdminSmsHealthFilter;
}

/** 一页门店 + 账户的原始行（列名与 SQL 别名一致）。 */
export interface PulseSmsAccountPageRow {
  storeId: number;
  storeName: string;
  contactPhone: string | null;
  ownerEmail: string;
  ownerName: string | null;
  ownerRealName: string | null;
  ownerAvatar: string | null;
  ownerWechatPhone: string | null;
  ownerLastActiveAt: Date | null;
  accountStoreId: number | null;
  balanceFen: number | null;
  totalRechargedFen: number | null;
  totalConsumedFen: number | null;
  sentSmsCount: number | null;
  accountUpdatedAt: Date | null;
  totalCount: bigint | number;
}

export interface PulseSmsAccountPage {
  rows: PulseSmsAccountPageRow[];
  total: number;
}

export interface PulseSmsAccountStatsRow {
  storeCount: bigint | number;
  totalBalanceFen: bigint | number | null;
  warningCount: bigint | number;
  exhaustedCount: bigint | number;
}

/**
 * 余额健康度表达式，与 `resolveSmsAccountHealth` 逐条对齐：
 * - 余额 <= 0 且累计消费 > 0 → exhausted；否则 → none
 * - 余额 > 0 且低于阈值 → warning；否则 → healthy
 */
function buildHealthExpression(warningThresholdFen: number): Prisma.Sql {
  return Prisma.sql`
    CASE
      WHEN COALESCE(a.balance_fen, 0) <= 0 THEN
        CASE
          WHEN COALESCE(a.total_consumed_fen, 0) > 0 THEN 'exhausted'
          ELSE 'none'
        END
      WHEN COALESCE(a.balance_fen, 0) < ${warningThresholdFen} THEN 'warning'
      ELSE 'healthy'
    END
  `;
}

/**
 * 关键词条件：主账号昵称（realName → name → 门店名）、手机号（门店联系电话 →
 * 微信手机号 → 占位邮箱里解析出的手机号）、门店名，任一命中即返回。
 *
 * 统一用 `lower(col) LIKE pattern` 复刻 JS 侧 `toLowerCase().includes()`，
 * `buildContainsPattern` 已转义 `%` `/` `_` 等特殊字符。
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
  const storeName = Prisma.sql`lower(s.name)`;

  return Prisma.sql`AND (
    ${displayName} LIKE ${pattern} ESCAPE '\\'
    OR ${phone} LIKE ${pattern} ESCAPE '\\'
    OR ${storeName} LIKE ${pattern} ESCAPE '\\'
  )`;
}

/** 可见范围条件：门店归属 + 软删 + 开发者测试门店排除。 */
function buildScopeCondition(scope: PulseSmsAccountScope): Prisma.Sql {
  const conditions: Prisma.Sql[] = [Prisma.sql`s.deleted_at IS NULL`];

  if (scope.storeIds !== null) {
    conditions.push(Prisma.sql`s.id IN (${Prisma.join(scope.storeIds)})`);
  } else if (scope.excludedOwnerEmails.length > 0) {
    conditions.push(
      Prisma.sql`u.email NOT IN (${Prisma.join(scope.excludedOwnerEmails)})`,
    );
  }

  return Prisma.sql`WHERE ${Prisma.join(conditions, ' AND ')}`;
}

const SMS_ACCOUNT_FROM = Prisma.sql`
  FROM stores s
  JOIN users u ON u.id = s.owner_id
  LEFT JOIN store_sms_accounts a ON a.store_id = s.id
`;

/**
 * 取一页门店短信账户。
 *
 * `COUNT(*) OVER ()` 顺带算出筛选后的总条数，省掉单独的 count 查询；
 * 排序与原先一致（`stores.id ASC`），翻页稳定。
 */
export async function loadPulseSmsAccountPage(
  prisma: PrismaService,
  filters: PulseSmsAccountPageFilters,
  pagination: { page: number; pageSize: number },
): Promise<PulseSmsAccountPage> {
  if (filters.storeIds !== null && filters.storeIds.length === 0) {
    return { rows: [], total: 0 };
  }

  const healthCondition = filters.health
    ? Prisma.sql`AND (${buildHealthExpression(filters.warningThresholdFen)}) = ${filters.health}::text`
    : Prisma.empty;

  const rows = await prisma.$queryRaw<PulseSmsAccountPageRow[]>`
    SELECT
      s.id AS "storeId",
      s.name AS "storeName",
      s.contact_phone AS "contactPhone",
      u.email AS "ownerEmail",
      u.name AS "ownerName",
      u.real_name AS "ownerRealName",
      u.avatar AS "ownerAvatar",
      u.wechat_phone AS "ownerWechatPhone",
      u.last_active_at AS "ownerLastActiveAt",
      a.store_id AS "accountStoreId",
      a.balance_fen AS "balanceFen",
      a.total_recharged_fen AS "totalRechargedFen",
      a.total_consumed_fen AS "totalConsumedFen",
      a.sent_sms_count AS "sentSmsCount",
      a.updated_at AS "accountUpdatedAt",
      COUNT(*) OVER () AS "totalCount"
    ${SMS_ACCOUNT_FROM}
    ${buildScopeCondition(filters)}
    ${buildKeywordCondition(filters.keyword)}
    ${healthCondition}
    ORDER BY s.id ASC
    LIMIT ${pagination.pageSize}
    OFFSET ${(pagination.page - 1) * pagination.pageSize}
  `;

  if (rows.length > 0) {
    return { rows, total: Number(rows[0].totalCount) };
  }

  // 页码越界时窗口函数没有行可承载总数，补一次窄 COUNT，
  // 保证与改造前一致：越界页仍返回真实 total（items 为空）。
  return { rows, total: await countPulseSmsAccounts(prisma, filters) };
}

/** 与分页查询同条件的总数（仅在页码越界时调用）。 */
async function countPulseSmsAccounts(
  prisma: PrismaService,
  filters: PulseSmsAccountPageFilters,
): Promise<number> {
  const rows = await prisma.$queryRaw<Array<{ total: bigint | number }>>`
    SELECT COUNT(*) AS total
    ${SMS_ACCOUNT_FROM}
    ${buildScopeCondition(filters)}
    ${buildKeywordCondition(filters.keyword)}
    ${
      filters.health
        ? Prisma.sql`AND (${buildHealthExpression(filters.warningThresholdFen)}) = ${filters.health}::text`
        : Prisma.empty
    }
  `;

  return Number(rows[0]?.total ?? 0);
}

/**
 * 概览统计：只吃关键词过滤、**忽略健康度 Tab**。
 *
 * 顶部「门店数 / 余额合计 / 预警 / 已耗尽」是全局概览，
 * 若跟随 Tab 收缩，切到「已耗尽」时门店数会等于耗尽数以外的值而失去意义。
 */
export async function loadPulseSmsAccountStats(
  prisma: PrismaService,
  filters: PulseSmsAccountScope & { keyword?: string },
): Promise<{
  storeCount: number;
  totalBalanceFen: number;
  warningCount: number;
  exhaustedCount: number;
}> {
  if (filters.storeIds !== null && filters.storeIds.length === 0) {
    return {
      storeCount: 0,
      totalBalanceFen: 0,
      warningCount: 0,
      exhaustedCount: 0,
    };
  }

  const health = buildHealthExpression(filters.warningThresholdFen);
  const rows = await prisma.$queryRaw<PulseSmsAccountStatsRow[]>`
    SELECT
      COUNT(*) AS "storeCount",
      COALESCE(SUM(COALESCE(a.balance_fen, 0)), 0) AS "totalBalanceFen",
      COUNT(*) FILTER (WHERE (${health}) = 'warning') AS "warningCount",
      COUNT(*) FILTER (WHERE (${health}) = 'exhausted') AS "exhaustedCount"
    ${SMS_ACCOUNT_FROM}
    ${buildScopeCondition(filters)}
    ${buildKeywordCondition(filters.keyword)}
  `;

  const row = rows[0];
  return {
    storeCount: Number(row?.storeCount ?? 0),
    totalBalanceFen: Number(row?.totalBalanceFen ?? 0),
    warningCount: Number(row?.warningCount ?? 0),
    exhaustedCount: Number(row?.exhaustedCount ?? 0),
  };
}
