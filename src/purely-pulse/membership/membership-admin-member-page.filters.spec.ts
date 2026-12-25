import {
  MEMBER_PAGE_FROM,
  buildOrderBy,
  buildStatusExpression,
  buildWhere,
} from './membership-admin-member-page.filters';
import type { PulseAdminMemberPageFilters } from './membership-admin-member-page.types';
import { resetMembershipPlanDurationsForTest } from '../../purely-profit/member/platform-membership/membership-expiry.utils';

/**
 * 会员列表筛选 SQL 单测。
 *
 * 这里不跑真实数据库，只固定「哪条口径进了 SQL」：
 * 状态表达式必须覆盖实列到期 / 推导到期（月 30 / 季 90 / 历史 AGES 730 / lifetime 730），
 * 且不再存在永不终期分支；到期推导的套餐天数取自 `resolveDerivedPlanValidDays`。
 */
/** 把 Prisma.sql 片段渲染成文本 + 参数，便于断言。 */
const renderSql = (value: unknown): { text: string; values: unknown[] } => {
  const fragment = value as { sql?: string; text?: string; values?: unknown[] };
  return {
    text: fragment.sql ?? fragment.text ?? '',
    values: fragment.values ?? [],
  };
};

const collectValues = (value: unknown): unknown[] => {
  const { values } = renderSql(value);
  return values.flatMap((item) => {
    if (item && typeof item === 'object' && 'values' in item) {
      return collectValues(item);
    }
    return [item];
  });
};

const baseFilters: PulseAdminMemberPageFilters = {
  storeIds: [18],
  excludedOwnerEmails: [],
};

describe('membership-admin-member-page.filters', () => {
  const now = new Date('2026-06-01T00:00:00.000Z');

  beforeEach(() => {
    resetMembershipPlanDurationsForTest();
  });

  it('状态表达式覆盖实列到期与各类推导到期，不再有永不过期分支', () => {
    const expression = buildStatusExpression(now);
    const sql = renderSql(expression).text;
    const values = collectValues(expression);

    expect(sql).toContain("WHEN st.ban_reason IS NOT NULL THEN 'banned'");
    expect(sql).toContain('p.expires_at IS NOT NULL');
    expect(sql).toContain('p.starts_at IS NOT NULL');
    expect(sql).toContain('p.expires_at >');
    expect(sql).toContain("interval '1 day'");
    expect(sql).not.toContain(
      "p.current_plan_id = 'lifetime' AND p.expires_at IS NULL",
    );
    expect(values).toContain('yearly');
    expect(values).toContain('lifetime');
  });

  it('到期推导的套餐天数取自套餐配置（月 30 / 季 90 / AGES 730）', () => {
    const values = collectValues(buildStatusExpression(now));

    expect(values).toContain(30);
    expect(values).toContain(90);
    expect(values).toContain(730);
  });

  it('状态筛选直接复用状态表达式，保证筛选与展示一致', () => {
    const where = renderSql(
      buildWhere({ ...baseFilters, status: 'banned' }, now),
    ).text;

    expect(where).toContain("THEN 'banned'");
    expect(where).toContain('=');
  });

  it('等级筛选按 plan 映射，lifetime 兼容历史 AGES', () => {
    expect(
      renderSql(buildWhere({ ...baseFilters, level: 'lifetime' }, now)).text,
    ).toContain("p.current_plan_id = 'yearly' AND p.expires_at IS NULL");
    expect(
      renderSql(buildWhere({ ...baseFilters, level: 'annual' }, now)).text,
    ).toContain('p.expires_at IS NOT NULL');
  });

  it('到期筛选覆盖实列到期与推导到期，阈值随窗口变化', () => {
    const sql = renderSql(
      buildWhere({ ...baseFilters, expiry: '1m' }, now),
    ).text;

    expect(sql).toContain('p.expires_at <=');
    expect(sql).toContain("interval '1 day'");
    expect(sql).toContain('p.current_plan_id IS NOT NULL');
    expect(sql).not.toContain("p.current_plan_id <> 'lifetime'");
    const values = collectValues(
      buildWhere({ ...baseFilters, expiry: '1m' }, now),
    );
    expect(values).toContainEqual(new Date('2026-07-01T00:00:00.000Z'));
  });

  it('合伙人筛选按已通过审核的合伙人存在性', () => {
    expect(
      renderSql(buildWhere({ ...baseFilters, partner: true }, now)).text,
    ).toContain('pt.id IS NOT NULL');
  });

  it('关键词同时匹配展示名与解析后的手机号', () => {
    const sql = renderSql(
      buildWhere({ ...baseFilters, keyword: '张三' }, now),
    ).text;

    expect(sql).toContain('lower(COALESCE(u.real_name, u.name, s.name))');
    expect(sql).toContain('substring(lower(u.email) from');
    expect(
      collectValues(buildWhere({ ...baseFilters, keyword: '张三' }, now)),
    ).toContain('%张三%');
  });

  it('排序指标缺失按 0 处理，并用门店 id 兜底', () => {
    expect(
      renderSql(
        buildOrderBy({ ...baseFilters, sortBy: 'revenue', sortOrder: 'desc' }),
      ).text,
    ).toContain('COALESCE(m.total_revenue_fen, 0) DESC, s.id ASC');
    expect(
      renderSql(
        buildOrderBy({
          ...baseFilters,
          sortBy: 'memberCount',
          sortOrder: 'asc',
        }),
      ).text,
    ).toContain('COALESCE(mc.member_count, 0) ASC, s.id ASC');
    expect(renderSql(buildOrderBy(baseFilters)).text).toContain('s.id ASC');
  });

  it('FROM 里合伙人取最新一条已通过的记录', () => {
    expect(renderSql(MEMBER_PAGE_FROM).text).toContain(
      'ORDER BY sp.reviewed_at DESC NULLS LAST',
    );
  });
});
