// 空间结算营销联动真实库回归：验证「消费流水 SUM + 等级阈值」合并为单条 SQL 后，
// 物化字段、消费流水、tier 计算与门店自定义阈值口径与旧双查询路径完全一致。
import type { PrismaService } from '../src/prisma/prisma.service';
import { MarketingConsumptionLinkService } from '../src/purely-profit/marketing/marketing-consumption-link.service';
import { createS11Prisma } from './s11-space-package.harness';
import { createS11StoreEnv } from './s11-space-package.fixtures';

jest.setTimeout(60_000);

describe('S11 空间结算营销联动真实库：合并查询口径回归', () => {
  let prisma: PrismaService;
  let service: MarketingConsumptionLinkService;

  beforeAll(async () => {
    prisma = createS11Prisma();
    await prisma.$connect();
    service = new MarketingConsumptionLinkService(prisma, {
      invalidateMarketingOverview: () => Promise.resolve(),
      invalidateMarketingCustomerDerived: () => Promise.resolve(),
      invalidateMembersDerived: () => Promise.resolve(),
    } as never);
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  const runInTx = (
    params: Parameters<
      MarketingConsumptionLinkService['linkSpaceSettlementConsumption']
    >[1],
  ) =>
    prisma.$transaction((tx) =>
      service.linkSpaceSettlementConsumption(tx, params),
    );

  it('新建会员走手机号归一化建档并写入物化字段、消费流水与默认等级', async () => {
    const env = await createS11StoreEnv(prisma, { memberCareEnabled: false });
    const checkoutAt = new Date('2026-12-26T08:30:00.000Z').getTime();

    await runInTx({
      storeId: env.storeId,
      guestName: '  王五  ',
      guestPhone: '+86 139-0000-2222',
      totalRevenueYuan: 200,
      paymentMethod: 'wechat',
      checkoutAt,
      itemsSummary: '包间2小时',
    });

    const customers = await prisma.marketingCustomer.findMany({
      where: { storeId: env.storeId },
    });
    expect(customers).toHaveLength(1);
    expect(customers[0]).toMatchObject({
      name: '王五',
      phone: '13900002222',
      totalSpent: 20000,
      visitCount: 1,
      tier: 'regular',
      lastVisitAt: new Date(checkoutAt),
    });
    const consumptions = await prisma.marketingConsumption.findMany({
      where: { storeId: env.storeId },
    });
    expect(consumptions).toHaveLength(1);
    expect(consumptions[0]).toMatchObject({
      customerId: customers[0].id,
      amount: 20000,
      payType: 'wechat',
      itemsSummary: '包间2小时',
    });
  });

  it('门店自定义等级设置下，按流水实时 SUM 升级到 gold / diamond 并累加 visitCount', async () => {
    const env = await createS11StoreEnv(prisma, { memberCareEnabled: false });
    await prisma.marketingMemberLevelSetting.create({
      data: {
        storeId: env.storeId,
        levels: {
          levels: [
            { id: 'gold', spendThreshold: 0 },
            { id: 'platinum', spendThreshold: 1000 }, // gold tier 门槛 = ¥1000 = 100000 分
            { id: 'diamond', spendThreshold: 2000 }, // diamond tier 门槛 = ¥2000 = 200000 分
          ],
        } as never,
      },
    });
    const checkoutAt = new Date('2026-12-26T10:00:00.000Z').getTime();
    const base = {
      storeId: env.storeId,
      guestName: '会员甲',
      guestPhone: '13812345678',
      paymentMethod: 'cash',
      checkoutAt,
    };

    await runInTx({ ...base, totalRevenueYuan: 600 });
    await runInTx({ ...base, totalRevenueYuan: 400 }); // 累计 ¥1000 → gold
    const afterGold = await prisma.marketingCustomer.findFirstOrThrow({
      where: { storeId: env.storeId, phone: '13812345678' },
    });
    expect(afterGold).toMatchObject({
      totalSpent: 100000,
      visitCount: 2,
      tier: 'gold',
    });

    await runInTx({ ...base, totalRevenueYuan: 1000 }); // 累计 ¥2000 → diamond
    const afterDiamond = await prisma.marketingCustomer.findUniqueOrThrow({
      where: { id: afterGold.id },
    });
    expect(afterDiamond).toMatchObject({
      totalSpent: 200000,
      visitCount: 3,
      tier: 'diamond',
    });
    expect(
      await prisma.marketingConsumption.count({
        where: { customerId: afterDiamond.id },
      }),
    ).toBe(3);
  });

  it('无有效手机号或金额 <= 0 时跳过，不产生会员与消费流水', async () => {
    const env = await createS11StoreEnv(prisma, { memberCareEnabled: false });
    await runInTx({
      storeId: env.storeId,
      guestPhone: '   ',
      totalRevenueYuan: 50,
      paymentMethod: 'cash',
      checkoutAt: Date.now(),
    });
    await runInTx({
      storeId: env.storeId,
      guestPhone: '13812340000',
      totalRevenueYuan: 0,
      paymentMethod: 'cash',
      checkoutAt: Date.now(),
    });
    expect(
      await prisma.marketingCustomer.count({ where: { storeId: env.storeId } }),
    ).toBe(0);
    expect(
      await prisma.marketingConsumption.count({
        where: { storeId: env.storeId },
      }),
    ).toBe(0);
  });
});
