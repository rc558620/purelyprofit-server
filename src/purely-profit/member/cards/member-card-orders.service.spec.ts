// 售卡订单卡片处置聚合：一次 groupBy 汇总，且不依赖枚举字面量（迁移未执行时不 500）
import type { PrismaService } from '../../../prisma/prisma.service';
import type { ClubCardOrderExpirationService } from '../../../purely-club/cards/club-card-order-expiration.service';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import type { MarketingSharedService } from '../../marketing/marketing-shared.service';
import { MemberCardOrdersService } from './member-card-orders.service';

/** 直接触达私有聚合方法：它承载「枚举未迁移也不打挂列表」这一保证 */
const callLoadCardAggregates = (
  service: MemberCardOrdersService,
  orderIds: number[],
) =>
  (
    service as unknown as {
      loadCardAggregates: (
        ids: number[],
      ) => Promise<Map<number, { cardCount: number; voidedCardCount: number }>>;
    }
  ).loadCardAggregates(orderIds);

const createService = (groupBy: jest.Mock): MemberCardOrdersService => {
  const prisma = { memberCard: { groupBy } } as unknown as PrismaService;
  const shared = {} as unknown as MarketingSharedService;
  const expiration = {} as ClubCardOrderExpirationService;
  return new MemberCardOrdersService(prisma, shared, expiration);
};

describe('loadCardAggregates - 查询形状', () => {
  it('只用一次 groupBy，且 where 里不带 status 枚举条件', async () => {
    const groupBy = jest.fn().mockResolvedValue([]);
    const service = createService(groupBy);

    await callLoadCardAggregates(service, [1, 2]);

    expect(groupBy).toHaveBeenCalledTimes(1);
    const arg = groupBy.mock.calls[0][0];
    // 关键：不得出现 status: 'voided' 这类字面量过滤，
    // 否则枚举未迁移时 PostgreSQL 会拒绝整个查询，连带打挂订单列表
    expect(arg.where).toEqual({ orderId: { in: [1, 2] } });
    expect(arg.by).toEqual(['orderId', 'status']);
  });

  it('空页不发查询', async () => {
    const groupBy = jest.fn();
    const service = createService(groupBy);

    await expect(callLoadCardAggregates(service, [])).resolves.toEqual(
      new Map(),
    );
    expect(groupBy).not.toHaveBeenCalled();
  });
});

describe('loadCardAggregates - 汇总口径', () => {
  it('按 (orderId, status) 分组汇总卡总数与作废卡数', async () => {
    const service = createService(
      jest.fn().mockResolvedValue([
        { orderId: 1, status: 'active', _count: { _all: 2 } },
        { orderId: 1, status: 'voided', _count: { _all: 1 } },
        { orderId: 2, status: 'voided', _count: { _all: 2 } },
      ]),
    );

    const map = await callLoadCardAggregates(service, [1, 2]);

    // 一单多卡部分作废
    expect(map.get(1)).toEqual({ cardCount: 3, voidedCardCount: 1 });
    // 全部作废
    expect(map.get(2)).toEqual({ cardCount: 2, voidedCardCount: 2 });
  });

  it('数据库里没有 voided 时（迁移未执行）作废数归零，其余照常', async () => {
    const service = createService(
      jest.fn().mockResolvedValue([
        { orderId: 7, status: 'active', _count: { _all: 2 } },
        { orderId: 7, status: 'expired', _count: { _all: 1 } },
      ]),
    );

    const map = await callLoadCardAggregates(service, [7]);

    expect(map.get(7)).toEqual({ cardCount: 3, voidedCardCount: 0 });
  });

  it('未关联售卡订单的卡（orderId 为 null）不参与聚合', async () => {
    const service = createService(
      jest.fn().mockResolvedValue([
        { orderId: null, status: 'voided', _count: { _all: 5 } },
        { orderId: 3, status: 'active', _count: { _all: 1 } },
      ]),
    );

    const map = await callLoadCardAggregates(service, [3]);

    expect(map.size).toBe(1);
    expect(map.get(3)).toEqual({ cardCount: 1, voidedCardCount: 0 });
  });

  it('本页没有关联卡的订单不出现在聚合结果中', async () => {
    const service = createService(jest.fn().mockResolvedValue([]));

    const map = await callLoadCardAggregates(service, [99]);

    expect(map.has(99)).toBe(false);
  });
});

describe('listOrders - 微信侧安全关单编排', () => {
  const user = { id: 1 } as unknown as AuthenticatedUser;

  it('先调用安全关单服务（带门店范围）再查列表，不再直翻本地状态', async () => {
    const prisma = {
      memberCardOrder: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
      memberCard: { groupBy: jest.fn().mockResolvedValue([]) },
    };
    const shared = {
      resolveMembershipManagedStoreId: jest.fn().mockResolvedValue(42),
    };
    const expiration = {
      scheduleBackgroundClose: jest.fn(),
    };
    const service = new MemberCardOrdersService(
      prisma as unknown as PrismaService,
      shared as unknown as MarketingSharedService,
      expiration as unknown as ClubCardOrderExpirationService,
    );

    const result = await service.listOrders(user, {});

    expect(expiration.scheduleBackgroundClose).toHaveBeenCalledWith({
      storeId: 42,
    });
    expect(result.items).toEqual([]);
  });

  it('无可管理门店时不触发关单', async () => {
    const shared = {
      resolveMembershipManagedStoreId: jest.fn().mockResolvedValue(null),
    };
    const expiration = { scheduleBackgroundClose: jest.fn() };
    const service = new MemberCardOrdersService(
      {} as PrismaService,
      shared as unknown as MarketingSharedService,
      expiration as unknown as ClubCardOrderExpirationService,
    );

    await expect(service.listOrders(user, {})).resolves.toMatchObject({
      items: [],
    });
    expect(expiration.scheduleBackgroundClose).not.toHaveBeenCalled();
  });
});
