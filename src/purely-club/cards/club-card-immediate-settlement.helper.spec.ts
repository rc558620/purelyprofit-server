// 购卡建单后即时落账补偿回归测试：防残留废单与重复扣储值
import type { MemberCardOrder } from '@prisma/client';
import { settleCreatedCardOrderNow } from './club-card-immediate-settlement.helper';

const BASE_ORDER = {
  id: 901,
  orderNo: 'MC202612270100',
  storeId: 11,
  planId: 7,
  planNameSnapshot: '十次卡',
  kind: 'times',
  quantity: 1,
  amount: 10000,
  unitAmount: 10000,
  paymentChannel: 'balance',
  status: 'unpaid',
  createdAt: new Date('2026-12-27T12:00:00.000Z'),
  expiresAt: new Date('2026-12-27T12:15:00.000Z'),
  paidAt: null,
} as unknown as MemberCardOrder;

const buildOptions = () => {
  const prisma = {
    memberCardOrder: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUnique: jest.fn(),
    },
  };
  const readerService = {
    reloadOrder: jest
      .fn()
      .mockResolvedValue({ ...BASE_ORDER, status: 'paid', paidAt: new Date() }),
    findFirstCardId: jest.fn().mockResolvedValue('88'),
    findCardAggregate: jest
      .fn()
      .mockResolvedValue({ cardCount: 1, voidedCardCount: 0 }),
  };
  const immediateSettlementService = { settle: jest.fn() };
  return {
    prisma,
    readerService,
    immediateSettlementService,
    options: {
      prisma: prisma as never,
      readerService: readerService as never,
      immediateSettlementService: immediateSettlementService as never,
      order: BASE_ORDER,
      priceFen: 10000,
      paymentMethod: 'balance' as const,
    },
  };
};

describe('settleCreatedCardOrderNow 即时落账补偿', () => {
  it('微信支付等无需即时落账时返回原 unpaid 视图与支付参数', async () => {
    const h = buildOptions();
    h.immediateSettlementService.settle.mockResolvedValue(null);

    const result = await settleCreatedCardOrderNow({
      ...h.options,
      paymentMethod: 'wechat',
    });

    expect(result.status).toBe('pending');
    expect(h.prisma.memberCardOrder.updateMany).not.toHaveBeenCalled();
  });

  it('落账失败且订单仍未支付时，条件关闭 unpaid 废单并原样抛出原错误', async () => {
    const h = buildOptions();
    const original = new Error('余额并发不足');
    h.immediateSettlementService.settle.mockRejectedValue(original);
    h.prisma.memberCardOrder.findUnique.mockResolvedValue(BASE_ORDER);

    await expect(settleCreatedCardOrderNow(h.options)).rejects.toBe(original);
    expect(h.prisma.memberCardOrder.updateMany).toHaveBeenCalledWith({
      where: { id: BASE_ORDER.id, status: 'unpaid' },
      data: { status: 'closed' },
    });
  });

  it('落账实际已提交为 paid（响应异常丢失）时返回 paid 视图，不让前端重试重复扣款', async () => {
    const h = buildOptions();
    h.immediateSettlementService.settle.mockRejectedValue(
      new Error('response timeout after commit'),
    );
    h.prisma.memberCardOrder.findUnique.mockResolvedValue({
      ...BASE_ORDER,
      status: 'paid',
      paidAt: new Date(),
    });

    const result = await settleCreatedCardOrderNow(h.options);

    expect(result.status).toBe('paid');
    expect(result.cardId).toBe('88');
  });

  it('落账成功但重读视图超时失败时，降级按 paid 返回成功结果', async () => {
    const h = buildOptions();
    h.immediateSettlementService.settle.mockResolvedValue({ cardId: 88 });
    h.readerService.reloadOrder.mockRejectedValue(new Error('read timeout'));

    const result = await settleCreatedCardOrderNow(h.options);

    expect(result.status).toBe('paid');
    expect(result.cardId).toBe('88');
  });
});
