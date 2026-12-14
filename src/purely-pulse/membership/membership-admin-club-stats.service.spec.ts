// 会员详情「会员运营统计」取数口径单测：会员数与等级分布必须排除已软删除客户，
// 与商家端会员列表、会员列表「按会员数量」排序保持同一口径。
//
// 同时固定 P0-3 的性能契约：
// - 会员聚合与充值 6 个周期各自只发一条 SQL（充值用 SUM(...) FILTER 一次产出）；
// - 门店只查一次，权限判断复用已加载的 owner 邮箱。
import type { AuthenticatedUser } from '../../purely-profit/auth/strategies/jwt.strategy';
import { PrismaService } from '../../prisma/prisma.service';
import type { RedisService } from '../../redis/redis.service';
import { PulseMembershipAccessService } from './membership-access.service';
import { PulseMembershipAdminClubStatsService } from './membership-admin-club-stats.service';
import { createRedisServiceMock } from './membership.service.test-mocks';

/** 把 $queryRaw 模板调用的 SQL 文本还原出来，便于按表名分流 mock。 */
const readSqlText = (call: unknown[]): string =>
  (call[0] as TemplateStringsArray).join('?');

const buildPrismaMock = (): {
  store: { findUnique: jest.Mock };
  $queryRaw: jest.Mock;
} => ({
  store: {
    findUnique: jest
      .fn()
      .mockResolvedValue({ id: 18, owner: { email: 'owner@example.com' } }),
  },
  $queryRaw: jest.fn().mockImplementation((strings: TemplateStringsArray) => {
    const sql = strings.join('?');
    if (sql.includes('marketing_customers')) {
      return Promise.resolve([
        { tier: 'regular', tier_count: BigInt(3), tier_balance: BigInt(500) },
      ]);
    }
    if (sql.includes('marketing_recharges')) {
      return Promise.resolve([
        {
          total_amount: BigInt(0),
          total_count: BigInt(0),
          today_amount: BigInt(0),
          month_amount: BigInt(0),
          quarter_amount: BigInt(0),
          year_amount: BigInt(0),
          last_year_amount: BigInt(0),
        },
      ]);
    }
    return Promise.resolve([]);
  }),
});

const buildService = () => {
  const prismaMock = buildPrismaMock();
  const accessService = {
    canAccessAdminMember: jest.fn().mockResolvedValue(true),
  } as unknown as PulseMembershipAccessService;
  const service = new PulseMembershipAdminClubStatsService(
    prismaMock as unknown as PrismaService,
    accessService,
    createRedisServiceMock() as unknown as RedisService,
  );

  return { service, prismaMock };
};

describe('PulseMembershipAdminClubStatsService', () => {
  it('会员数与等级分布排除已软删除客户', async () => {
    const { service, prismaMock } = buildService();

    const result = await service.getAdminMemberClubStats(
      { sub: 1 } as unknown as AuthenticatedUser,
      18,
    );

    const customerSql = prismaMock.$queryRaw.mock.calls
      .map(readSqlText)
      .find((sql: string) => sql.includes('marketing_customers'));
    expect(customerSql).toContain('deleted_at IS NULL');
    expect(customerSql).toContain('store_id = ?');

    expect(result.totalMemberCount).toBe(3);
    expect(result.levelBreakdown.free).toBe(3);
    expect(result.pendingBalanceFen).toBe(500);
  });

  it('充值 6 个周期合并为一条聚合 SQL', async () => {
    const { service, prismaMock } = buildService();

    const result = await service.getAdminMemberClubStats(
      { sub: 1 } as unknown as AuthenticatedUser,
      18,
    );

    const rechargeCalls = prismaMock.$queryRaw.mock.calls
      .map(readSqlText)
      .filter((sql: string) => sql.includes('marketing_recharges'));
    expect(rechargeCalls).toHaveLength(1);
    expect(rechargeCalls[0]).toContain('FILTER');

    expect(result.totalRechargeFen).toBe(0);
    expect(result.rechargeCount).toBe(0);
  });

  it('门店只查一次，权限判断复用已加载的 owner 邮箱', async () => {
    const { service, prismaMock } = buildService();

    await service.getAdminMemberClubStats(
      { sub: 1 } as unknown as AuthenticatedUser,
      18,
    );

    expect(prismaMock.store.findUnique).toHaveBeenCalledTimes(1);
  });

  it('无权访问时抛 403，不落到会员统计查询', async () => {
    const prismaMock = buildPrismaMock();
    const accessService = {
      canAccessAdminMember: jest.fn().mockResolvedValue(false),
    } as unknown as PulseMembershipAccessService;
    const service = new PulseMembershipAdminClubStatsService(
      prismaMock as unknown as PrismaService,
      accessService,
      createRedisServiceMock() as unknown as RedisService,
    );

    await expect(
      service.getAdminMemberClubStats(
        { sub: 1 } as unknown as AuthenticatedUser,
        18,
      ),
    ).rejects.toThrow('暂无权限查看会员运营数据');
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
  });
});
