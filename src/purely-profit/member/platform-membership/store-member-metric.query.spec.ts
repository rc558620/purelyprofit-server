import type { PrismaService } from '../../../prisma/prisma.service';
import {
  addStoreMemberRevenue,
  loadStoreMemberMetric,
  loadStoreMemberMetrics,
  mapStoreMemberMetricRecord,
  recordStoreAdminGrant,
  recordStoreWechatRecharge,
} from './store-member-metric.query';

/**
 * 会员累计指标读写单测。
 *
 * 这几条写入是「会员列表 / 详情金额」的唯一来源，写错会直接让运营看到错误金额，
 * 因此固定住：增量语义、BigInt 折算、脏数据不做算术。
 */
describe('store-member-metric.query', () => {
  const buildMetric = (overrides: Record<string, unknown> = {}) => ({
    storeId: 18,
    rechargeCount: 1,
    rechargedAmountFen: 9900,
    lastRechargedAt: new Date('2026-05-21T10:00:00.000Z'),
    adminGrantCount: 0,
    totalRevenueFen: BigInt(12800),
    ...overrides,
  });

  const buildPrisma = () => ({
    storeMemberMetric: {
      findMany: jest.fn().mockResolvedValue([buildMetric()]),
      findUnique: jest.fn().mockResolvedValue(buildMetric()),
      upsert: jest.fn().mockResolvedValue({}),
    },
  });

  it('行映射把 BigInt 累计营业额折算为 number', () => {
    expect(mapStoreMemberMetricRecord(buildMetric())).toEqual({
      storeId: 18,
      rechargeCount: 1,
      rechargedAmountFen: 9900,
      lastRechargedAt: new Date('2026-05-21T10:00:00.000Z'),
      adminGrantCount: 0,
      totalRevenueFen: 12800,
    });
  });

  it('批量读取按 storeId 建索引；空集合不查库', async () => {
    const prisma = buildPrisma();

    const metrics = await loadStoreMemberMetrics(
      prisma as unknown as PrismaService,
      [18],
    );
    expect(metrics.get(18)?.totalRevenueFen).toBe(12800);

    const empty = await loadStoreMemberMetrics(
      prisma as unknown as PrismaService,
      [],
    );
    expect(empty.size).toBe(0);
    expect(prisma.storeMemberMetric.findMany).toHaveBeenCalledTimes(1);
  });

  it('单店读取没有指标行时返回 null', async () => {
    const prisma = buildPrisma();
    prisma.storeMemberMetric.findUnique.mockResolvedValue(null);

    await expect(
      loadStoreMemberMetric(prisma as unknown as PrismaService, 18),
    ).resolves.toBeNull();
  });

  it('微信充值按笔累加：次数 +1、金额累加、最近一次取本笔时间', async () => {
    const prisma = buildPrisma();
    const paidAt = new Date('2026-06-01T00:00:00.000Z');

    await recordStoreWechatRecharge(prisma as unknown as PrismaService, {
      storeId: 18,
      amountFen: 46800,
      paidAt,
    });

    expect(prisma.storeMemberMetric.upsert).toHaveBeenCalledWith({
      where: { storeId: 18 },
      create: {
        storeId: 18,
        rechargeCount: 1,
        rechargedAmountFen: 46800,
        lastRechargedAt: paidAt,
      },
      update: {
        rechargeCount: { increment: 1 },
        rechargedAmountFen: { increment: 46800 },
        lastRechargedAt: paidAt,
      },
    });
  });

  it('后台设置等级只累加 adminGrantCount，不计入充值', async () => {
    const prisma = buildPrisma();

    await recordStoreAdminGrant(prisma as unknown as PrismaService, 18);

    expect(prisma.storeMemberMetric.upsert).toHaveBeenCalledWith({
      where: { storeId: 18 },
      create: { storeId: 18, adminGrantCount: 1 },
      update: { adminGrantCount: { increment: 1 } },
    });
  });

  it('营业额增量用 BigInt 累加，删单为负数', async () => {
    const prisma = buildPrisma();

    await addStoreMemberRevenue(prisma as unknown as PrismaService, {
      storeId: 18,
      deltaFen: 4900,
    });
    expect(prisma.storeMemberMetric.upsert).toHaveBeenLastCalledWith({
      where: { storeId: 18 },
      create: { storeId: 18, totalRevenueFen: BigInt(4900) },
      update: { totalRevenueFen: { increment: BigInt(4900) } },
    });

    await addStoreMemberRevenue(prisma as unknown as PrismaService, {
      storeId: 18,
      deltaFen: -4900,
    });
    expect(prisma.storeMemberMetric.upsert).toHaveBeenLastCalledWith({
      where: { storeId: 18 },
      create: { storeId: 18, totalRevenueFen: BigInt(-4900) },
      update: { totalRevenueFen: { increment: BigInt(-4900) } },
    });
  });

  it('零值与脏数据不触发写入', async () => {
    const prisma = buildPrisma();

    await addStoreMemberRevenue(prisma as unknown as PrismaService, {
      storeId: 18,
      deltaFen: 0,
    });
    await addStoreMemberRevenue(prisma as unknown as PrismaService, {
      storeId: 18,
      deltaFen: Number.NaN,
    });

    expect(prisma.storeMemberMetric.upsert).not.toHaveBeenCalled();
  });
});
