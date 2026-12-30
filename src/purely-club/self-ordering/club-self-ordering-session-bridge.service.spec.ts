import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { applyInventoryDeductionsInTransaction } from '../../purely-profit/goods/inventory/inventory-stock.write';
import {
  ClubSelfOrderingSessionBridgeService,
  SelfOrderStockSettleError,
} from './club-self-ordering-session-bridge.service';

jest.mock('../../purely-profit/goods/inventory/inventory-stock.write', () => ({
  applyInventoryDeductionsInTransaction: jest.fn(),
}));

/**
 * 空间账单桥接测试：
 * - 支付成功入账：锁 active 会话行 → 追加到账单末尾（sourceType=member_self_order）→ 累加 itemsCost → 严格扣库存
 * - 库存不足/会话已结/扣库存抛错：直接向上抛，整笔回滚，绝不「尽力扣减」
 */
describe('ClubSelfOrderingSessionBridgeService', () => {
  let service: ClubSelfOrderingSessionBridgeService;
  const deductMock = applyInventoryDeductionsInTransaction as jest.Mock;

  const tx = {
    $queryRaw: jest.fn(),
    spaceSessionItem: {
      findFirst: jest.fn(),
      aggregate: jest.fn(),
      createMany: jest.fn(),
    },
    spaceSession: { update: jest.fn(), findUnique: jest.fn() },
  };

  const items = [
    {
      id: 11,
      productId: '101',
      productName: '可口可乐',
      categoryName: '酒水饮料',
      salePrice: 800,
      costPrice: 300,
      quantity: 2,
    },
    {
      id: 12,
      productId: '201',
      productName: '乐事薯片',
      categoryName: '零食小吃',
      salePrice: 1000,
      costPrice: 600,
      quantity: 1,
    },
  ];

  const append = (): Promise<void> =>
    service.appendPaidItemsToSession(tx as never, {
      sessionId: 42,
      orderNo: 'SF-1',
      sourceChannel: 'balance',
      items,
    });

  beforeEach(async () => {
    jest.clearAllMocks();
    tx.$queryRaw.mockResolvedValue([{ id: 42, storeId: 7, status: 'active' }]);
    tx.spaceSessionItem.findFirst.mockResolvedValue(null);
    tx.spaceSessionItem.aggregate.mockResolvedValue({ _max: { sortOrder: 4 } });
    tx.spaceSessionItem.createMany.mockResolvedValue({ count: 2 });
    tx.spaceSession.update.mockResolvedValue({});
    deductMock.mockResolvedValue(undefined);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ClubSelfOrderingSessionBridgeService,
        { provide: PrismaService, useValue: {} },
      ],
    }).compile();
    service = module.get<ClubSelfOrderingSessionBridgeService>(
      ClubSelfOrderingSessionBridgeService,
    );
  });

  it('首次入账：先锁会话行，追加到账单末尾并标记 member_self_order 来源', async () => {
    await append();

    expect(tx.$queryRaw.mock.calls[0][0].join(' ')).toContain('FOR UPDATE');
    expect(tx.spaceSessionItem.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          sessionId: 42,
          productId: '101',
          salePrice: 800,
          profit: 500,
          quantity: 2,
          sortOrder: 5,
          sourceType: 'member_self_order',
          sourceChannel: 'balance',
          sourceOrderNo: 'SF-1',
          sourceOrderItemId: 11,
        }),
        expect.objectContaining({
          productId: '201',
          profit: 400,
          sortOrder: 6,
        }),
      ],
    });
  });

  it('规格行写入 specSignature / specNames，无规格行不携带 specNames', async () => {
    await service.appendPaidItemsToSession(tx as never, {
      sessionId: 42,
      orderNo: 'SF-2',
      sourceChannel: 'wechat',
      items: [
        {
          ...items[0],
          specSignature: 'sig-11',
          specNames: ['大杯'],
          quantity: 1,
        },
        items[1],
      ],
    });

    const { data } = tx.spaceSessionItem.createMany.mock.calls[0][0] as {
      data: Array<Record<string, unknown>>;
    };
    expect(data[0]).toEqual(
      expect.objectContaining({
        specSignature: 'sig-11',
        specNames: ['大杯'],
        profit: 500,
      }),
    );
    expect(data[1]).toEqual(expect.objectContaining({ specSignature: null }));
    expect(data[1].specNames).toBeUndefined();
  });

  it('按售价 × 数量累加会话 itemsCost，严格扣库存但不挂房间会话回填键', async () => {
    await append();

    expect(tx.spaceSession.update).toHaveBeenCalledWith({
      where: { id: 42 },
      data: { itemsCost: { increment: 2600 } },
    });
    expect(deductMock).toHaveBeenCalledTimes(1);
    const params = deductMock.mock.calls[0][0];
    expect(params).toMatchObject({
      storeId: 7,
      operatorStaffId: null,
      adjustType: 'sale',
      items: [
        { productId: 101, quantity: 2 },
        { productId: 201, quantity: 1 },
      ],
    });
    // 自助单已线上付款：若落 relatedSpaceSessionId，房间结账会回填 saleOrderId，
    // 之后删除房间销售单会把自助单商品库存误回滚加回（而线上货款并未退给顾客）。
    expect('relatedSpaceSessionId' in params).toBe(false);
    expect(params.relatedSpaceSessionId).toBeUndefined();
  });

  it('库存不足时包装为确定性 SelfOrderStockSettleError（仍抛错让整单事务回滚）', async () => {
    deductMock.mockRejectedValueOnce(
      new BadRequestException('商品【可口可乐】可用库存不足（可用 0）'),
    );

    const pending = append();
    await expect(pending).rejects.toBeInstanceOf(SelfOrderStockSettleError);
    await expect(pending).rejects.toThrow('库存不足');
  });

  it('商品软删/不存在（不存在或无权访问）与 NotFoundException 同样识别为确定性库存业务失败', async () => {
    deductMock.mockRejectedValueOnce(
      new Error('商品【可口可乐】不存在或无权访问'),
    );
    await expect(append()).rejects.toBeInstanceOf(SelfOrderStockSettleError);

    deductMock.mockRejectedValueOnce(new NotFoundException('商品不存在'));
    await expect(append()).rejects.toBeInstanceOf(SelfOrderStockSettleError);
  });

  it('瞬时异常（连接中断 / 5xx / Prisma P2034 死锁）原样透传，不包装为确定性库存失败', async () => {
    const connError = new Error('Connection terminated');
    deductMock.mockRejectedValueOnce(connError);
    await expect(append()).rejects.toBe(connError);

    const deadlock = new Prisma.PrismaClientKnownRequestError(
      'Deadlock detected',
      { code: 'P2034', clientVersion: Prisma.prismaVersion.client },
    );
    deductMock.mockRejectedValueOnce(deadlock);
    await expect(append()).rejects.toBe(deadlock);
  });

  it('空间会话已结账时拒绝入账，不写明细也不扣库存', async () => {
    tx.$queryRaw.mockResolvedValueOnce([
      { id: 42, storeId: 7, status: 'settled' },
    ]);

    await expect(append()).rejects.toBeInstanceOf(ConflictException);
    expect(tx.spaceSessionItem.createMany).not.toHaveBeenCalled();
    expect(deductMock).not.toHaveBeenCalled();
  });

  it('重复入账幂等短路：不重复写明细、不累加金额、不重复扣库存', async () => {
    tx.spaceSessionItem.findFirst.mockResolvedValue({ id: 999 });

    await append();

    expect(tx.spaceSessionItem.createMany).not.toHaveBeenCalled();
    expect(tx.spaceSession.update).not.toHaveBeenCalled();
    expect(deductMock).not.toHaveBeenCalled();
  });

  it('订单无商品行时直接返回', async () => {
    await service.appendPaidItemsToSession(tx as never, {
      sessionId: 42,
      orderNo: 'SF-empty',
      sourceChannel: 'wechat',
      items: [],
    });

    expect(tx.$queryRaw).not.toHaveBeenCalled();
    expect(tx.spaceSessionItem.createMany).not.toHaveBeenCalled();
  });
});
