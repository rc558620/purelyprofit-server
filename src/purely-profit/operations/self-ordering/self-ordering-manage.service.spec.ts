// 商家端自助订单只读列表单测：只查已支付已入账单，进度只按 settledAt（已入账/已结账）区分
import { ProfitSelfOrderingManageService } from './self-ordering-manage.service';
import {
  QueryProfitSelfOrdersDto,
  SelfOrderListFilter,
} from './dto/self-ordering-manage.dto';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';

describe('ProfitSelfOrderingManageService（只读自助订单列表）', () => {
  const user = { id: 1, name: '店长' } as unknown as AuthenticatedUser;
  const paidRow = {
    id: 10,
    orderNo: 'SF1001',
    storeId: 7,
    sessionId: 101,
    spaceId: 303,
    remark: '加冰',
    itemTotalAmount: 1800,
    payableAmount: 1800,
    paymentStatus: 'paid',
    version: 1,
    paidAt: new Date('2026-12-29T11:00:00.000Z'),
    settledAt: null,
    createdAt: new Date('2026-12-28T06:32:00.000Z'),
    items: [
      {
        id: 91,
        productId: '501',
        productName: '矿泉水',
        categoryName: '饮料',
        imageUrl: 'https://img.example.com/w.png',
        salePrice: 600,
        quantity: 3,
        specSignature: null,
        specs: [],
      },
    ],
  };

  const buildService = (rows = [paidRow], total = 1) => {
    const prisma = {
      selfOrder: {
        count: jest.fn().mockResolvedValue(total),
        findMany: jest.fn().mockResolvedValue(rows),
      },
      space: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 303,
            name: 'A03',
            zone: { name: '大厅' },
            type: { name: '卡座' },
          },
        ]),
      },
    };
    const commerceAccess = {
      resolveSingleStoreIdWithAllPermissions: jest.fn().mockReturnValue(7),
    };
    const service = new ProfitSelfOrderingManageService(
      prisma as never,
      commerceAccess as never,
    );
    return { service, prisma };
  };

  it('默认仅查询 paymentStatus=paid 且未软删除的本店订单，不含录入/旧 status 条件', async () => {
    const { service, prisma } = buildService();
    await service.listOrders(user, {
      status: SelfOrderListFilter.ALL,
    } as never);
    const where = prisma.selfOrder.findMany.mock.calls[0][0].where;
    expect(where).toMatchObject({
      storeId: 7,
      paymentStatus: 'paid',
      deletedAt: null,
    });
    expect(where).not.toHaveProperty('entryStatus');
    expect(where).not.toHaveProperty('status');
  });

  it('状态筛选 posted 查 settledAt=null，settled 查 settledAt 非空', async () => {
    const posted = buildService();
    await posted.service.listOrders(user, {
      status: SelfOrderListFilter.POSTED,
    } as never);
    expect(
      posted.prisma.selfOrder.findMany.mock.calls[0][0].where,
    ).toMatchObject({ paymentStatus: 'paid', settledAt: null });

    const settled = buildService();
    await settled.service.listOrders(user, {
      status: SelfOrderListFilter.SETTLED,
    } as never);
    expect(
      settled.prisma.selfOrder.findMany.mock.calls[0][0].where,
    ).toMatchObject({ paymentStatus: 'paid', settledAt: { not: null } });
  });

  it('返回纯只读契约字段：settledAt 为 null 表示已入账，不回传 status/entryStatus/progressStatus', async () => {
    const { service } = buildService();
    const res = await service.listOrders(user, {} as never);
    expect(res.total).toBe(1);
    expect(res.items).toHaveLength(1);
    const item = res.items[0] as unknown as Record<string, unknown>;
    expect(item).toMatchObject({
      orderNo: 'SF1001',
      spaceName: '大厅 · 卡座 · A03',
      settledAt: null,
      itemTotalAmount: 1800,
    });
    expect(res.items[0].items[0]).toMatchObject({
      imageUrl: 'https://img.example.com/w.png',
      specNames: [],
      salePrice: 600,
      quantity: 3,
      lineTotalAmount: 1800,
    });
    for (const banned of [
      'status',
      'paymentStatus',
      'entryStatus',
      'progressStatus',
      'enteredByName',
      'rejectReason',
    ]) {
      expect(item).not.toHaveProperty(banned);
    }
  });

  it('指定日期 date 按上海时区当日范围过滤（优先于 preset）', async () => {
    const { service, prisma } = buildService([], 0);
    const query = Object.assign(new QueryProfitSelfOrdersDto(), {
      status: SelfOrderListFilter.ALL,
      preset: '30d',
      date: '2026-12-27',
      limit: 20,
      offset: 0,
    });
    await service.listOrders(user, query);

    const findManyArgs = prisma.selfOrder.findMany.mock.calls[0][0] as {
      where: { createdAt?: { gte: Date; lte: Date } };
    };
    expect(findManyArgs.where.createdAt?.gte.toISOString()).toBe(
      '2026-12-26T16:00:00.000Z',
    );
    expect(findManyArgs.where.createdAt?.lte.toISOString()).toBe(
      '2026-12-27T15:59:59.999Z',
    );
  });
});
