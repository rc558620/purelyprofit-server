import { NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '../../prisma/prisma.service';
import { ClubCardContextService } from './club-card-context.service';
import { ClubCardQueryService } from './club-card-query.service';
import type { ClubCurrentContext } from '../stores/club-stores.types';
import type { AuthenticatedUser } from '../../purely-profit/auth/strategies/jwt.strategy';
import {
  decodeClubCursor,
  encodeClubCursor,
} from '../shared/club-keyset-cursor.util';

const OWNER_USER = { id: 201, phone: '13800138000' } as AuthenticatedUser;

/** 卡包列表游标键：与 service 内声明保持一致（单键 createdAt，不可空） */
const CARD_CURSOR_KEYS = [{ field: 'createdAt', nullable: false }];

const buildContext = (): ClubCurrentContext =>
  ({
    user: { id: 201, phone: '13800138000' },
    store: { id: 11, name: '望京店' },
  }) as unknown as ClubCurrentContext;

/** 卡视图所需最小字段（与 CARD_VIEW_SELECT 白名单一致） */
const buildCardRow = (
  id: number,
  createdAt: Date,
  storeId = 11,
): Record<string, unknown> => ({
  id,
  storeId,
  planId: 3,
  cardNo: `MC${id}`,
  kind: 'times',
  nameSnapshot: '10 次卡',
  status: 'active',
  startsAt: new Date(1_700_000_000_000),
  expiresAt: null,
  totalTimes: 10,
  remainTimes: 8,
  createdAt,
});

describe('ClubCardQueryService · 我的卡包游标分页', () => {
  let service: ClubCardQueryService;

  const prismaService = {
    $transaction: jest.fn(),
    memberCard: {
      count: jest.fn(),
      findMany: jest.fn(),
      findFirst: jest.fn(),
    },
    memberCardTransaction: {
      findMany: jest.fn(),
      groupBy: jest.fn(),
    },
  };
  const contextService = {
    assertStoreMatches: jest.fn(),
    resolveOwnCustomerIds: jest.fn(),
    resolveStoreNames: jest.fn(),
    listAvailablePlans: jest.fn(),
  };

  beforeEach(async () => {
    jest.clearAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ClubCardQueryService,
        { provide: PrismaService, useValue: prismaService },
        { provide: ClubCardContextService, useValue: contextService },
      ],
    }).compile();

    service = module.get<ClubCardQueryService>(ClubCardQueryService);

    prismaService.memberCardTransaction.groupBy.mockResolvedValue([]);
    contextService.resolveOwnCustomerIds.mockResolvedValue([55]);
    contextService.resolveStoreNames.mockResolvedValue(
      new Map([[11, '望京店']]),
    );
  });

  it('两个只读查询并行发出，不再独占一个事务连接', async () => {
    prismaService.memberCard.findMany.mockResolvedValue([
      buildCardRow(1, new Date(1_761_100_000_000)),
    ]);
    prismaService.memberCard.count.mockResolvedValue(1);

    await service.listMyCards(buildContext());

    expect(prismaService.$transaction).not.toHaveBeenCalled();
  });

  it('首屏不带游标条件，默认隐藏已退款的卡', async () => {
    prismaService.memberCard.findMany.mockResolvedValue([
      buildCardRow(1, new Date(1_761_100_000_000)),
    ]);
    prismaService.memberCard.count.mockResolvedValue(1);

    await service.listMyCards(buildContext());

    const findManyArg = prismaService.memberCard.findMany.mock.calls[0][0];
    expect(findManyArg).toMatchObject({
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      // 每页 20 条时多取一行判末页
      take: 21,
    });
    expect(findManyArg).not.toHaveProperty('skip');
    expect(findManyArg.where).toEqual({
      customerId: { in: [55] },
      AND: [{ status: { not: 'refunded' } }],
    });
  });

  it('total 是筛选后总数，count 与列表用同一个 where', async () => {
    prismaService.memberCard.findMany.mockResolvedValue([
      buildCardRow(1, new Date(1_761_100_000_000)),
    ]);
    prismaService.memberCard.count.mockResolvedValue(23);

    const result = await service.listMyCards(buildContext(), {
      status: 'active',
    });

    const findManyWhere =
      prismaService.memberCard.findMany.mock.calls[0][0].where;
    const countWhere = prismaService.memberCard.count.mock.calls[0][0].where;
    expect(countWhere).toEqual(findManyWhere);
    // 状态派生过滤与游标条件都在 AND 里，不互相覆盖
    expect(findManyWhere.AND[0]).toMatchObject({ status: 'active' });
    expect(result.total).toBe(23);
  });

  it('翻页用「createdAt 更小 / 同刻 id 更小」条件，不丢也不重', async () => {
    const createdAt = new Date(1_761_100_000_000);
    const cursorRow = buildCardRow(9, createdAt);
    const cursor = encodeClubCursor(
      [cursorRow.createdAt as Date],
      cursorRow.id as number,
    );
    prismaService.memberCard.findMany.mockResolvedValue([]);
    prismaService.memberCard.count.mockResolvedValue(10);

    await service.listMyCards(buildContext(), { cursor });

    const findManyArg = prismaService.memberCard.findMany.mock.calls[0][0];
    // Prisma DateTime 过滤只接受 Date，不能传毫秒数字
    expect(findManyArg.where.AND[1]).toEqual({
      OR: [{ createdAt: { lt: createdAt } }, { createdAt, id: { lt: 9 } }],
    });
    // 计数不带游标条件，避免 total 随翻页递减
    expect(
      prismaService.memberCard.count.mock.calls[0][0].where.AND,
    ).toHaveLength(1);
  });

  it('末页 nextCursor 为 null；有下一页时由本页最后一行编码', async () => {
    const rows = [
      buildCardRow(3, new Date(1_761_100_000_000)),
      buildCardRow(2, new Date(1_761_000_000_000)),
    ];

    // 只有一行且 limit=1：无更多
    prismaService.memberCard.findMany.mockResolvedValue([rows[0]]);
    prismaService.memberCard.count.mockResolvedValue(1);
    const lastPage = await service.listMyCards(buildContext(), { limit: 1 });
    expect(lastPage.nextCursor).toBeNull();

    // 多取到一行：还有下一页，游标取「本页最后一行」而不是多取行
    prismaService.memberCard.findMany.mockResolvedValue(rows);
    const firstPage = await service.listMyCards(buildContext(), { limit: 1 });
    expect(firstPage.items).toHaveLength(1);
    expect(
      decodeClubCursor(firstPage.nextCursor ?? undefined, CARD_CURSOR_KEYS),
    ).toEqual({
      values: [rows[0].createdAt as Date],
      id: rows[0].id as number,
    });
  });

  it('游标非法时 400，且不发起查询', async () => {
    await expect(
      service.listMyCards(buildContext(), { cursor: '20' }),
    ).rejects.toThrow('cursor 格式不合法');
    expect(prismaService.memberCard.findMany).not.toHaveBeenCalled();
  });

  it('本人没有任何顾客档案时返回空页，不查库', async () => {
    contextService.resolveOwnCustomerIds.mockResolvedValue([]);

    await expect(service.listMyCards(buildContext())).resolves.toEqual({
      items: [],
      nextCursor: null,
      total: 0,
      hasMore: false,
    });
    expect(prismaService.memberCard.findMany).not.toHaveBeenCalled();
  });

  it('withTotal=false 时跳过 count，末页由 hasMore 判定', async () => {
    const rows = [buildCardRow(1, new Date(1_700_000_000_000))];
    prismaService.memberCard.findMany.mockResolvedValue(rows);

    const result = await service.listMyCards(buildContext(), {
      limit: 10,
      withTotal: false,
    });

    expect(prismaService.memberCard.count).not.toHaveBeenCalled();
    expect(result.total).toBeNull();
    expect(result.hasMore).toBe(false);
    expect(result.nextCursor).toBeNull();
  });

  it('kind 筛选：列表与 count 共用同一 kind 条件，翻页时与游标条件并列不互相覆盖', async () => {
    const createdAt = new Date(1_761_100_000_000);
    const cursor = encodeClubCursor([createdAt], 9);

    prismaService.memberCard.findMany.mockResolvedValue([]);
    prismaService.memberCard.count.mockResolvedValue(5);

    await service.listMyCards(buildContext(), { kind: 'monthly', cursor });

    const findManyWhere =
      prismaService.memberCard.findMany.mock.calls[0][0].where;
    const countWhere = prismaService.memberCard.count.mock.calls[0][0].where;

    expect(findManyWhere.AND).toHaveLength(3);
    expect(findManyWhere.AND[0]).toEqual({ status: { not: 'refunded' } });
    expect(findManyWhere.AND[1]).toEqual({ kind: 'monthly' });
    expect(findManyWhere.AND[2]).toEqual({
      OR: [{ createdAt: { lt: createdAt } }, { createdAt, id: { lt: 9 } }],
    });
    // count 不带游标，但必须带与列表一致的 kind 与状态条件
    expect(countWhere).toEqual({
      customerId: { in: [55] },
      AND: [{ status: { not: 'refunded' } }, { kind: 'monthly' }],
    });
  });

  it('无 store 的纯用户上下文也能查跨店卡包，且严格限定本人 customerIds', async () => {
    contextService.resolveOwnCustomerIds.mockResolvedValue([55, 56]);
    contextService.resolveStoreNames.mockResolvedValue(
      new Map([
        [11, '望京店'],
        [22, '朝阳店'],
      ]),
    );
    prismaService.memberCard.count.mockResolvedValue(2);
    prismaService.memberCard.findMany.mockResolvedValue([
      buildCardRow(1, new Date(1_761_100_000_000), 22),
      buildCardRow(2, new Date(1_761_000_000_000), 11),
    ]);

    const result = await service.listMyCards({
      user: OWNER_USER,
    });

    expect(contextService.resolveOwnCustomerIds).toHaveBeenCalledWith(201);
    const findManyArg = prismaService.memberCard.findMany.mock.calls[0][0];
    expect(findManyArg.where.customerId).toEqual({ in: [55, 56] });
    expect(result.items.map((item) => item.storeNames)).toEqual([
      ['朝阳店'],
      ['望京店'],
    ]);
  });

  it('卡详情只查本人 customerIds 下的卡；他人卡按不存在抛 404 且不读流水', async () => {
    contextService.resolveOwnCustomerIds.mockResolvedValue([55, 56]);
    // 模拟他人卡不在 customerIds 范围内，Prisma findFirst 返回 null
    prismaService.memberCard.findFirst.mockResolvedValue(null);

    await expect(
      service.getCardDetail({ user: OWNER_USER }, 999),
    ).rejects.toThrow(NotFoundException);

    expect(prismaService.memberCard.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 999, customerId: { in: [55, 56] } },
      }),
    );
    expect(prismaService.memberCardTransaction.findMany).not.toHaveBeenCalled();
  });

  it('卡详情命中本人卡时正常返回详情与使用记录（无 store 上下文）', async () => {
    prismaService.memberCard.findFirst.mockResolvedValue(
      buildCardRow(88, new Date(1_761_100_000_000), 11),
    );
    prismaService.memberCardTransaction.findMany.mockResolvedValue([
      {
        id: 5,
        storeId: 11,
        changeType: 'purchase',
        status: 'success',
        deltaTimes: 10,
        afterTimes: 10,
        relatedSpaceNameSnapshot: null,
        relatedSaleOrderNo: null,
        remark: null,
        createdAt: new Date(1_761_100_000_000),
      },
    ]);

    const detail = await service.getCardDetail({ user: OWNER_USER }, 88);

    expect(detail.id).toBe('88');
    expect(detail.storeNames).toEqual(['望京店']);
    expect(detail.usageRecords).toHaveLength(1);
  });

  it('本人无任何顾客档案时查卡详情直接 404，不发起卡表查询', async () => {
    contextService.resolveOwnCustomerIds.mockResolvedValue([]);

    await expect(
      service.getCardDetail({ user: OWNER_USER }, 88),
    ).rejects.toThrow(NotFoundException);
    expect(prismaService.memberCard.findFirst).not.toHaveBeenCalled();
  });

  it('开台预扣未确认期间：卡片剩余次数加回未消费预扣，不误显次数用尽（与无预扣流水的详情自洽）', async () => {
    const row = {
      ...buildCardRow(1, new Date(1_761_100_000_000)),
      totalTimes: 1,
      remainTimes: 0,
    };
    prismaService.memberCard.findMany.mockResolvedValue([row]);
    prismaService.memberCard.count.mockResolvedValue(1);
    prismaService.memberCardTransaction.groupBy.mockResolvedValue([
      { cardId: 1, _sum: { deltaTimes: -1 } },
    ]);

    const result = await service.listMyCards(buildContext());

    expect(prismaService.memberCardTransaction.groupBy).toHaveBeenCalledWith({
      by: ['cardId'],
      where: {
        cardId: { in: [1] },
        changeType: 'reserve',
        status: 'pending',
      },
      _sum: { deltaTimes: true },
    });
    expect(result.items[0].remainTimes).toBe(1);
    expect(result.items[0].status).toBe('active');
  });

  it('卡详情同样按加回未确认预扣展示剩余次数，且使用记录不含 pending 预扣', async () => {
    prismaService.memberCard.findFirst.mockResolvedValue({
      ...buildCardRow(9, new Date(1_761_100_000_000)),
      totalTimes: 3,
      remainTimes: 1,
    });
    prismaService.memberCardTransaction.groupBy.mockResolvedValue([
      { cardId: 9, _sum: { deltaTimes: -2 } },
    ]);
    prismaService.memberCardTransaction.findMany.mockResolvedValue([]);

    const detail = await service.getCardDetail({ user: OWNER_USER }, 9);

    expect(detail.remainTimes).toBe(3);
    expect(detail.status).toBe('active');
    expect(detail.usageRecords).toEqual([]);
  });

  it('显式按状态筛选时，usedUp 排除仍有未确认预扣的锁定卡', async () => {
    prismaService.memberCard.findMany.mockResolvedValue([]);
    prismaService.memberCard.count.mockResolvedValue(0);

    await service.listMyCards(buildContext(), { status: 'usedUp' });

    const findManyArg = prismaService.memberCard.findMany.mock.calls[0][0];
    expect(findManyArg.where.AND[0]).toEqual({
      OR: [
        { status: 'exhausted' },
        expect.objectContaining({
          status: 'active',
          transactions: { none: { changeType: 'reserve', status: 'pending' } },
        }),
      ],
    });
  });
});
