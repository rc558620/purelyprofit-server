import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { CacheInvalidatorService } from '../../redis/cache-invalidator.service';
import { MarketingConsumptionLinkService } from './marketing-consumption-link.service';

function createTransactionMock() {
  return {
    $queryRaw: jest.fn().mockResolvedValue([{ totalAmount: 0, levels: null }]),
    marketingCustomer: {
      findFirst: jest.fn(),
      update: jest.fn(),
      create: jest.fn(),
    },
    marketingConsumption: {
      create: jest.fn(),
      aggregate: jest.fn(),
    },
    marketingMemberLevelSetting: {
      findUnique: jest.fn(),
    },
  };
}

describe('MarketingConsumptionLinkService', () => {
  let service: MarketingConsumptionLinkService;
  let tx: ReturnType<typeof createTransactionMock>;
  const redisService = {
    delByPattern: jest.fn().mockResolvedValue(undefined),
  };
  const cacheInvalidatorService = {
    invalidateMarketingOverview: jest.fn().mockResolvedValue(undefined),
    invalidateMarketingCustomerDerived: jest.fn().mockResolvedValue(undefined),
    invalidateMembersDerived: jest.fn().mockResolvedValue(undefined),
  };

  const baseParams = {
    storeId: 18,
    guestName: '王五',
    guestPhone: '13900001111',
    totalRevenueYuan: 200,
    paymentMethod: 'cash',
    checkoutAt: new Date('2026-08-02T10:00:00.000Z').getTime(),
    itemsSummary: '包间2小时、矿泉水 × 2',
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    tx = createTransactionMock();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        MarketingConsumptionLinkService,
        { provide: PrismaService, useValue: {} },
        { provide: RedisService, useValue: redisService },
        {
          provide: CacheInvalidatorService,
          useValue: cacheInvalidatorService,
        },
      ],
    }).compile();
    service = module.get<MarketingConsumptionLinkService>(
      MarketingConsumptionLinkService,
    );
  });

  it('无手机号时跳过联动（不查询会员、不写消费）', async () => {
    await service.linkSpaceSettlementConsumption(tx as never, {
      ...baseParams,
      guestPhone: '  ',
    });

    expect(tx.marketingCustomer.findFirst).not.toHaveBeenCalled();
    expect(tx.marketingCustomer.create).not.toHaveBeenCalled();
    expect(tx.marketingConsumption.create).not.toHaveBeenCalled();
  });

  it('结算金额 <= 0（纯退款/纯抵扣）时跳过联动', async () => {
    await service.linkSpaceSettlementConsumption(tx as never, {
      ...baseParams,
      totalRevenueYuan: 0,
    });
    await service.linkSpaceSettlementConsumption(tx as never, {
      ...baseParams,
      totalRevenueYuan: -10,
    });

    expect(tx.marketingCustomer.findFirst).not.toHaveBeenCalled();
    expect(tx.marketingConsumption.create).not.toHaveBeenCalled();
  });

  it('已有会员时 update 物化字段（全额计入）并写消费流水', async () => {
    tx.marketingCustomer.findFirst.mockResolvedValue({
      id: 9,
      totalSpent: 100000, // ¥1000.00
    });

    await service.linkSpaceSettlementConsumption(tx as never, baseParams);

    expect(tx.marketingCustomer.findFirst).toHaveBeenCalledWith({
      where: { storeId: 18, phone: '13900001111', deletedAt: null },
      orderBy: { id: 'desc' },
      select: { id: true },
    });
    expect(tx.marketingCustomer.update).toHaveBeenNthCalledWith(1, {
      where: { id: 9 },
      data: {
        totalSpent: { increment: 20000 }, // ¥200.00
        visitCount: { increment: 1 },
        lastVisitAt: new Date(baseParams.checkoutAt),
      },
    });
    // tier 不再随物化字段一起写，而是按消费流水聚合结果单独落库
    expect(tx.marketingCustomer.update).toHaveBeenNthCalledWith(2, {
      where: { id: 9 },
      data: { tier: 'regular' },
    });
    expect(tx.marketingConsumption.create).toHaveBeenCalledWith({
      data: {
        storeId: 18,
        customerId: 9,
        amount: 20000,
        balancePaid: 0,
        pointsDeducted: 0,
        payType: 'cash',
        itemsSummary: '包间2小时、矿泉水 × 2',
      },
    });
  });

  it('无会员时 create 会员并初始化物化字段与消费流水', async () => {
    tx.marketingCustomer.findFirst.mockResolvedValue(null);
    tx.marketingCustomer.create.mockResolvedValue({ id: 99 });

    await service.linkSpaceSettlementConsumption(tx as never, baseParams);

    expect(tx.marketingCustomer.create).toHaveBeenCalledWith({
      data: {
        storeId: 18,
        name: '王五',
        phone: '13900001111',
        totalSpent: 20000,
        visitCount: 1,
        lastVisitAt: new Date(baseParams.checkoutAt),
      },
    });
    expect(tx.marketingCustomer.update).toHaveBeenCalledWith({
      where: { id: 99 },
      data: { tier: 'regular' },
    });
    expect(tx.marketingConsumption.create).toHaveBeenCalledWith({
      data: {
        storeId: 18,
        customerId: 99,
        amount: 20000,
        balancePaid: 0,
        pointsDeducted: 0,
        payType: 'cash',
        itemsSummary: '包间2小时、矿泉水 × 2',
      },
    });
  });

  it('无姓名时使用默认昵称「空间顾客」', async () => {
    tx.marketingCustomer.findFirst.mockResolvedValue(null);
    tx.marketingCustomer.create.mockResolvedValue({ id: 99 });

    await service.linkSpaceSettlementConsumption(tx as never, {
      ...baseParams,
      guestName: '   ',
    });

    expect(tx.marketingCustomer.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          name: '空间顾客',
        }),
      }),
    );
  });

  it('空间支付方式映射到营销支付方式（wechat→wechat，groupon_voucher→cash）', async () => {
    tx.marketingCustomer.findFirst.mockResolvedValue({ id: 9, totalSpent: 0 });
    tx.marketingCustomer.update.mockResolvedValue({});

    await service.linkSpaceSettlementConsumption(tx as never, {
      ...baseParams,
      paymentMethod: 'wechat',
    });
    await service.linkSpaceSettlementConsumption(tx as never, {
      ...baseParams,
      paymentMethod: 'groupon_voucher',
    });

    const payTypes = tx.marketingConsumption.create.mock.calls.map(
      (call) => call[0].data.payType,
    );
    expect(payTypes).toEqual(['wechat', 'cash']);
  });

  it('累计消费达到 gold 门槛时等级升级（流水 SUM 与等级阈值合并为 1 次查询）', async () => {
    tx.marketingCustomer.findFirst.mockResolvedValue({ id: 9 });
    // 消费流水聚合 ¥5000.00：本次 ¥100 + 历史 ¥4900，刚好达到 gold 门槛
    // （gold 门槛取自会员等级设置 platinum.spendThreshold，默认 ¥5000）
    tx.$queryRaw.mockResolvedValue([{ totalAmount: 500000, levels: null }]);

    await service.linkSpaceSettlementConsumption(tx as never, {
      ...baseParams,
      totalRevenueYuan: 100,
    });

    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    expect(tx.marketingConsumption.aggregate).not.toHaveBeenCalled();
    expect(tx.marketingMemberLevelSetting.findUnique).not.toHaveBeenCalled();
    expect(tx.marketingCustomer.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ tier: 'gold' }),
      }),
    );
  });

  it('等级阈值按门店会员等级设置判定，而非硬编码 ¥2000', async () => {
    tx.marketingCustomer.findFirst.mockResolvedValue({ id: 9 });
    // 消费流水聚合 ¥1000.00：本次 ¥100 + 历史 ¥900，达到门店自定义门槛
    tx.$queryRaw.mockResolvedValue([
      {
        totalAmount: 100000,
        levels: {
          levels: [
            { id: 'gold', spendThreshold: 0 },
            { id: 'platinum', spendThreshold: 1000 }, // → gold 门槛 ¥1000
            { id: 'diamond', spendThreshold: 10000 },
          ],
        },
      },
    ]);

    await service.linkSpaceSettlementConsumption(tx as never, {
      ...baseParams,
      totalRevenueYuan: 100, // → ¥1000，达到配置门槛
    });

    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    expect(tx.marketingCustomer.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ tier: 'gold' }),
      }),
    );
  });

  it('invalidateMarketingDerived 失效 overview / 派生缓存', async () => {
    await service.invalidateMarketingDerived(18);

    expect(
      cacheInvalidatorService.invalidateMarketingOverview,
    ).toHaveBeenCalledWith(18);
    // 列表 / 详情由统一失效器一次遍历清理，不再逐个 delByPattern
    expect(redisService.delByPattern).not.toHaveBeenCalled();
    // 联动会写 totalSpent / visitCount / lastVisitAt / tier，会员快照与会员中心
    // 派生缓存必须一并失效，否则等级与最近活跃读数陈旧到 TTL 到期
    expect(
      cacheInvalidatorService.invalidateMarketingCustomerDerived,
    ).toHaveBeenCalledWith(18);
    expect(
      cacheInvalidatorService.invalidateMembersDerived,
    ).toHaveBeenCalledWith(18);
  });

  it('带国家码/连字符的手机号先归一化，命中已有会员而不重复建档', async () => {
    tx.marketingCustomer.findFirst.mockResolvedValue({ id: 9, totalSpent: 0 });

    await service.linkSpaceSettlementConsumption(tx as never, {
      ...baseParams,
      guestPhone: '+86 139-0000-1111',
    });

    expect(tx.marketingCustomer.findFirst).toHaveBeenCalledWith({
      where: { storeId: 18, phone: '13900001111', deletedAt: null },
      orderBy: { id: 'desc' },
      select: { id: true },
    });
    expect(tx.marketingCustomer.create).not.toHaveBeenCalled();
  });

  it('无法归一化的手机号跳过联动，避免写入脏档案', async () => {
    await service.linkSpaceSettlementConsumption(tx as never, {
      ...baseParams,
      guestPhone: '12345',
    });

    expect(tx.marketingCustomer.findFirst).not.toHaveBeenCalled();
    expect(tx.marketingCustomer.create).not.toHaveBeenCalled();
  });
});
