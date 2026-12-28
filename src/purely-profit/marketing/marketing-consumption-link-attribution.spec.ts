// 空间结算营销联动：customerId 归属优先与储值抵扣入账回归测试
import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '../../prisma/prisma.service';
import { CacheInvalidatorService } from '../../redis/cache-invalidator.service';
import { MarketingConsumptionLinkService } from './marketing-consumption-link.service';

const createTxMock = () => ({
  $queryRaw: jest.fn().mockResolvedValue([{ totalAmount: 0, levels: null }]),
  marketingCustomer: {
    findFirst: jest.fn(),
    update: jest.fn(),
    create: jest.fn(),
  },
  marketingConsumption: { create: jest.fn() },
});

const baseParams = {
  storeId: 18,
  guestName: '张三',
  guestPhone: '13900001111',
  totalRevenueYuan: 100,
  paymentMethod: 'cash',
  checkoutAt: new Date('2026-12-27T10:00:00.000Z').getTime(),
};

describe('MarketingConsumptionLinkService - 归属与储值记账修复', () => {
  let service: MarketingConsumptionLinkService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        MarketingConsumptionLinkService,
        { provide: PrismaService, useValue: {} },
        {
          provide: CacheInvalidatorService,
          useValue: {
            invalidateMarketingOverview: jest.fn(),
            invalidateMarketingCustomerDerived: jest.fn(),
            invalidateMembersDerived: jest.fn(),
          },
        },
      ],
    }).compile();
    service = module.get(MarketingConsumptionLinkService);
  });

  it('开台已识别 customerId 但无手机号时仍按 customerId 记账（不漏记消费）', async () => {
    const tx = createTxMock();
    tx.marketingCustomer.findFirst.mockResolvedValue({ id: 21 });

    await service.linkSpaceSettlementConsumption(tx as never, {
      ...baseParams,
      customerId: 21,
      guestPhone: null,
    });

    expect(tx.marketingCustomer.findFirst).toHaveBeenCalledWith({
      where: { id: 21, storeId: 18, deletedAt: null },
      select: { id: true },
    });
    expect(tx.marketingCustomer.create).not.toHaveBeenCalled();
    expect(tx.marketingConsumption.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ customerId: 21 }),
      }),
    );
  });

  it('同时传 customerId 与手机号时优先用 customerId，不把消费错记到他人手机号档案', async () => {
    const tx = createTxMock();
    tx.marketingCustomer.findFirst.mockResolvedValue({ id: 21 });

    await service.linkSpaceSettlementConsumption(tx as never, {
      ...baseParams,
      customerId: 21,
      guestPhone: '13899999999',
    });

    expect(tx.marketingCustomer.findFirst).toHaveBeenCalledTimes(1);
    expect(tx.marketingCustomer.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 21, storeId: 18, deletedAt: null },
      }),
    );
  });

  it('按实际储值抵扣额写入 balancePaid；全额储值支付时 payType 记为 balance', async () => {
    const tx = createTxMock();
    tx.marketingCustomer.findFirst.mockResolvedValue({ id: 21 });

    await service.linkSpaceSettlementConsumption(tx as never, {
      ...baseParams,
      customerId: 21,
      totalRevenueYuan: 100,
      balancePaidYuan: 100,
      paymentMethod: 'wechat',
    });
    expect(tx.marketingConsumption.create).toHaveBeenLastCalledWith({
      data: expect.objectContaining({
        amount: 10000,
        balancePaid: 10000,
        payType: 'balance',
      }),
    });

    await service.linkSpaceSettlementConsumption(tx as never, {
      ...baseParams,
      customerId: 21,
      totalRevenueYuan: 100,
      balancePaidYuan: 40,
      paymentMethod: 'cash',
    });
    expect(tx.marketingConsumption.create).toHaveBeenLastCalledWith({
      data: expect.objectContaining({
        amount: 10000,
        balancePaid: 4000,
        payType: 'cash',
      }),
    });
  });
});
