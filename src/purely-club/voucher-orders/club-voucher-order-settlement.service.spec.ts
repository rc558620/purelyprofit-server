import type { CacheInvalidatorService } from '../../redis/cache-invalidator.service';
import type { PrismaService } from '../../prisma/prisma.service';
import type { ScanOrderingRealtimeService } from '../scan-ordering/scan-ordering-realtime.service';
import type { ClubPaymentModeService } from '../payments/club-payment-mode.service';
import {
  isVoucherCodeUniqueViolation,
  pickUniqueVoucherCode,
} from './club-voucher-order-payment.helper';
import { ClubVoucherOrderSettlementService } from './club-voucher-order-settlement.service';
import { VOUCHER_CODE_RETRY_TIMES } from './club-voucher-order-payment.types';

/** 唯一约束冲突（P2002）：并发抢占同一枚候选券码 */
const uniqueViolation = (): Error =>
  Object.assign(new Error('Unique constraint failed on voucher_code'), {
    code: 'P2002',
  });

const order = {
  id: 501,
  storeId: 11,
  orderNo: 'VC20261116000001',
  orderNoSnapshot: 'VC20261116000001',
  productId: 21,
  quantity: 1,
  paidAmountFen: 9900,
  paymentChannel: 'wechat',
  pointsDeductFen: 0,
  pointsUsed: 0,
  customerId: 7,
  guestName: '张三',
  guestPhone: '13800000000',
  productName: '双人套餐',
  categoryName: '餐饮',
  remark: null,
  createdAt: new Date('2026-11-16T00:00:00.000Z'),
};

describe('pickUniqueVoucherCode（事务外批量查重）', () => {
  it('一次 IN 查询挑出未被占用的候选码', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const code = await pickUniqueVoucherCode({
      clubVoucherOrder: { findMany },
    } as never);

    expect(code).toMatch(/^[A-Z0-9]+$/);
    expect(findMany).toHaveBeenCalledTimes(1);
    const where = findMany.mock.calls[0]![0].where as {
      voucherCode: { in: string[] };
    };
    expect(where.voucherCode.in).toHaveLength(VOUCHER_CODE_RETRY_TIMES);
    expect(where.voucherCode.in).toContain(code);
  });

  it('候选码全被占用时抛「券码生成失败」（不再逐条重试查询）', async () => {
    const findMany = jest.fn().mockImplementation((args: unknown) => {
      const where = (args as { where: { voucherCode: { in: string[] } } })
        .where;
      return Promise.resolve(
        where.voucherCode.in.map((voucherCode) => ({ voucherCode })),
      );
    });

    await expect(
      pickUniqueVoucherCode({ clubVoucherOrder: { findMany } } as never),
    ).rejects.toThrow('券码生成失败，请重试');
    expect(findMany).toHaveBeenCalledTimes(1);
  });

  it('只认 P2002，其它错误不得触发换码重试', () => {
    expect(isVoucherCodeUniqueViolation(uniqueViolation())).toBe(true);
    expect(isVoucherCodeUniqueViolation(new Error('db down'))).toBe(false);
    expect(isVoucherCodeUniqueViolation(null)).toBe(false);
  });
});

describe('ClubVoucherOrderSettlementService 落账券码', () => {
  const buildTx = () => ({
    clubVoucherOrder: {
      findUnique: jest.fn().mockResolvedValue(order),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      update: jest.fn().mockImplementation((args: { data: unknown }) => ({
        ...order,
        status: 'pending',
        voucherCode: (args.data as { voucherCode: string }).voucherCode,
      })),
    },
    marketingProduct: {
      findUnique: jest.fn().mockResolvedValue({ stock: 10, validDays: 30 }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    marketingCustomer: {
      findFirst: jest.fn().mockResolvedValue({
        id: order.customerId,
        totalSpent: 0,
        balance: 0,
      }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      update: jest.fn().mockResolvedValue({}),
    },
    marketingPointsRecord: { create: jest.fn() },
    marketingConsumption: { create: jest.fn(), findFirst: jest.fn() },
    marketingMemberLevelSetting: {
      findUnique: jest.fn().mockResolvedValue(null),
    },
    marketingPromotion: { findFirst: jest.fn().mockResolvedValue(null) },
    $queryRaw: jest.fn().mockResolvedValue([
      {
        total_spent: 0,
        visit_count: 0,
        balance: 0,
        points: 0,
        tier: 'regular',
      },
    ]),
  });

  const realtimeService = {
    publishVoucherOrderCreated: jest.fn(),
    // 落账后补发的 C 端状态事件（晚到支付时详情页据此回源）
    publishVoucherOrderStatusChanged: jest.fn(),
  };
  const cacheInvalidatorService = {
    invalidateMarketingCustomerDerived: jest.fn(),
    invalidateMembersDerived: jest.fn(),
  };

  const buildService = (prisma: Record<string, unknown>) =>
    new ClubVoucherOrderSettlementService(
      prisma as unknown as PrismaService,
      {} as ClubPaymentModeService,
      cacheInvalidatorService as unknown as CacheInvalidatorService,
      realtimeService as unknown as ScanOrderingRealtimeService,
    );

  beforeEach(() => {
    jest.clearAllMocks();
    cacheInvalidatorService.invalidateMarketingCustomerDerived.mockResolvedValue(
      undefined,
    );
  });

  it('券码在事务外查重，事务内不再按券码回查', async () => {
    const tx = buildTx();
    const prisma = {
      clubVoucherOrder: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn((fn: (client: unknown) => unknown) => fn(tx)),
    };

    const view = await buildService(prisma).completePayment(order.id, 9900);

    expect(prisma.clubVoucherOrder.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    // 事务内只允许按 id 定位订单，不得再出现 voucherCode 条件
    for (const call of tx.clubVoucherOrder.findUnique.mock.calls) {
      expect(
        (call[0] as { where: Record<string, unknown> }).where,
      ).not.toHaveProperty('voucherCode');
    }
    expect(view.voucherCode).toMatch(/^[A-Z0-9]+$/);
  });

  it('落账成功日志带出收款主体，一行即可验收 sp/sub 是否落库', async () => {
    const tx = buildTx();
    tx.clubVoucherOrder.update.mockImplementation(
      (args: { data: { voucherCode: string } }) => ({
        ...order,
        status: 'pending',
        voucherCode: args.data.voucherCode,
        spMchId: '1004668090',
        subMchId: '1004782093',
      }),
    );
    const prisma = {
      clubVoucherOrder: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn((fn: (client: unknown) => unknown) => fn(tx)),
    };
    const service = buildService(prisma);
    const logSpy = jest.spyOn(
      (service as unknown as { logger: { log: (message: string) => void } })
        .logger,
      'log',
    );

    await service.completePayment(order.id, 9900);

    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('sp_mch_id=1004668090'),
    );
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('sub_mch_id=1004782093'),
    );
  });

  it('并发抢码（P2002）时换码重跑落账，行为与改造前一致', async () => {
    const tx = buildTx();
    const prisma = {
      clubVoucherOrder: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest
        .fn()
        .mockRejectedValueOnce(uniqueViolation())
        .mockImplementationOnce((fn: (client: unknown) => unknown) => fn(tx)),
    };

    const view = await buildService(prisma).completePayment(order.id, 9900);

    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    // 每次重试都重新取一枚候选码（仍是一条批量查询）
    expect(prisma.clubVoucherOrder.findMany).toHaveBeenCalledTimes(2);
    expect(view.status).toBe('pending');
  });

  it('非 P2002 错误不重试，直接冒泡（避免无意义地重复扣库存）', async () => {
    const prisma = {
      clubVoucherOrder: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn().mockRejectedValue(new Error('db down')),
    };

    await expect(
      buildService(prisma).completePayment(order.id, 9900),
    ).rejects.toThrow('db down');
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it('建单已预留库存时只消费预留，不再二次扣减商品库存', async () => {
    const reservedOrder = { ...order, quantity: 2, stockReservedQuantity: 2 };
    const tx = buildTx();
    tx.clubVoucherOrder.findUnique.mockResolvedValue(reservedOrder);
    const prisma = {
      clubVoucherOrder: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn((fn: (client: unknown) => unknown) => fn(tx)),
    };

    await buildService(prisma).completePayment(order.id, 9900);

    // 建单已扣过一次库存，落账再扣就会双扣；这里必须只清零预留标记
    expect(tx.marketingProduct.updateMany).not.toHaveBeenCalled();
    expect(tx.clubVoucherOrder.updateMany).toHaveBeenCalledWith({
      where: {
        id: order.id,
        stockReservedQuantity: { gte: 2 },
      },
      data: { stockReservedQuantity: { decrement: 2 } },
    });
  });

  it('空间套餐落账：按冻结有效期天数起算，且只消费券份数预占、不触碰实物库存', async () => {
    const spacePackageOrder = {
      ...order,
      usage: 'space',
      quantity: 2,
      paidAmountFen: 39800,
      stockReservedQuantity: 2,
      validDaysSnapshot: 30,
    };
    const tx = buildTx();
    tx.clubVoucherOrder.findUnique.mockResolvedValue(spacePackageOrder);
    tx.clubVoucherOrder.update.mockImplementation(
      (args: { data: { voucherCode: string; expiresAt: Date } }) => ({
        ...spacePackageOrder,
        status: 'pending',
        voucherCode: args.data.voucherCode,
        expiresAt: args.data.expiresAt,
      }),
    );
    const prisma = {
      clubVoucherOrder: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn((fn: (client: unknown) => unknown) => fn(tx)),
    };
    const paidAtMs = new Date('2026-12-20T00:00:00.000Z').getTime();

    await buildService(prisma).completePayment(spacePackageOrder.id, 39800, {
      paidAtMs,
    });

    expect(tx.clubVoucherOrder.update).toHaveBeenCalledWith({
      where: { id: spacePackageOrder.id },
      data: expect.objectContaining({
        status: 'pending',
        // 有效期取订单冻结的 30 天，而不是商品当前配置
        expiresAt: new Date('2027-01-19T00:00:00.000Z'),
      }),
    });
    // 建单时已预留券份数：落账只清预留标记，不再扣商品库存，也不触碰实物商品
    expect(tx.marketingProduct.updateMany).not.toHaveBeenCalled();
    expect(tx.clubVoucherOrder.updateMany).toHaveBeenCalledWith({
      where: { id: spacePackageOrder.id, stockReservedQuantity: { gte: 2 } },
      data: { stockReservedQuantity: { decrement: 2 } },
    });
  });

  it('建单已预占积分时落账不再二次扣减', async () => {
    // 建单时已扣（pointsReservedAt 非空），落账再扣就是重复扣
    const reservedOrder = {
      ...order,
      pointsUsed: 100,
      pointsDeductFen: 500,
      pointsReservedAt: new Date('2026-11-29T00:00:00.000Z'),
    };
    const tx = buildTx();
    tx.clubVoucherOrder.findUnique.mockResolvedValue(reservedOrder);
    const prisma = {
      clubVoucherOrder: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn((fn: (client: unknown) => unknown) => fn(tx)),
    };

    await buildService(prisma).completePayment(order.id, 9900);

    expect(tx.marketingPointsRecord.create).not.toHaveBeenCalled();
    expect(tx.marketingCustomer.updateMany).not.toHaveBeenCalled();
  });

  it('历史订单（未预占）仍在落账时扣减积分，避免老单白拿', async () => {
    const legacyOrder = {
      ...order,
      pointsUsed: 100,
      pointsDeductFen: 500,
      pointsReservedAt: null,
    };
    const tx = buildTx();
    tx.clubVoucherOrder.findUnique.mockResolvedValue(legacyOrder);
    const prisma = {
      clubVoucherOrder: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn((fn: (client: unknown) => unknown) => fn(tx)),
    };

    await buildService(prisma).completePayment(order.id, 9900);

    expect(tx.marketingCustomer.updateMany).toHaveBeenCalledWith({
      where: { id: order.customerId, points: { gte: 100 } },
      data: { points: { decrement: 100 } },
    });
    expect(tx.marketingPointsRecord.create).toHaveBeenCalled();
  });

  it('微信支付落账同样写会员消费流水与消费指标（全渠道统一口径）', async () => {
    const tx = buildTx();
    const prisma = {
      clubVoucherOrder: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn((fn: (client: unknown) => unknown) => fn(tx)),
    };

    await buildService(prisma).completePayment(order.id, 9900);

    expect(tx.marketingConsumption.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        storeId: order.storeId,
        customerId: order.customerId,
        amount: 9900,
        balancePaid: 0,
        payType: 'wechat',
        orderNo: order.orderNo,
      }),
    });
    // applyCustomerMetrics 通过 update marketing_customers ... RETURNING 原子更新指标
    expect(tx.$queryRaw).toHaveBeenCalled();
  });

  it('积分全抵零元支付同样记会员消费（金额含积分抵扣）且不重复扣积分', async () => {
    const zeroPayOrder = {
      ...order,
      paidAmountFen: 0,
      pointsDeductFen: 9900,
      pointsUsed: 100,
      pointsReservedAt: new Date('2026-11-29T00:00:00.000Z'),
    };
    const tx = buildTx();
    tx.clubVoucherOrder.findUnique.mockResolvedValue(zeroPayOrder);
    const prisma = {
      clubVoucherOrder: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn((fn: (client: unknown) => unknown) => fn(tx)),
    };

    await buildService(prisma).completePayment(zeroPayOrder.id, 0);

    expect(tx.marketingConsumption.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        amount: 9900,
        balancePaid: 0,
        pointsDeducted: 9900,
        actualPointsDeducted: 100,
        payType: 'wechat',
        orderNo: order.orderNo,
      }),
    });
    expect(tx.marketingPointsRecord.create).not.toHaveBeenCalled();
    expect(tx.$queryRaw).toHaveBeenCalled();
  });

  it('余额支付落账：统一写消费流水 + 扣余额并同步会员指标', async () => {
    const balanceOrder = {
      ...order,
      paymentChannel: 'balance',
      paidAmountFen: 5000,
      pointsDeductFen: 0,
    };
    const tx = buildTx();
    tx.clubVoucherOrder.findUnique.mockResolvedValue(balanceOrder);
    tx.marketingCustomer.findFirst.mockResolvedValue({
      id: order.customerId,
      totalSpent: 0,
      balance: 10000,
    });
    const prisma = {
      clubVoucherOrder: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn((fn: (client: unknown) => unknown) => fn(tx)),
    };

    await buildService(prisma).completePayment(balanceOrder.id, 5000);

    expect(tx.marketingConsumption.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        amount: 5000,
        balancePaid: 5000,
        payType: 'balance',
        orderNo: order.orderNo,
      }),
    });
    expect(tx.$queryRaw).toHaveBeenCalled();
  });

  it('落账后先广播商家新单与 C 端状态，缓存失效失败也不影响广播', async () => {
    const tx = buildTx();
    const prisma = {
      clubVoucherOrder: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn((fn: (client: unknown) => unknown) => fn(tx)),
    };
    cacheInvalidatorService.invalidateMarketingCustomerDerived.mockRejectedValue(
      new Error('redis down'),
    );

    await expect(
      buildService(prisma).completePayment(order.id, 9900),
    ).resolves.toBeDefined();

    // 新单通知是商家弹窗/语音的唯一来源：失效抛错不能把它挡住，
    // 否则 job 重试时幂等命中（paidOrder=null）会让这次广播永久丢失
    expect(realtimeService.publishVoucherOrderCreated).toHaveBeenCalledWith(
      expect.objectContaining({
        orderNo: order.orderNo,
        storeId: order.storeId,
      }),
    );
    // C 端详情只监听 status_changed：晚到落账必须补发，否则券码要重新进页面才显示
    expect(
      realtimeService.publishVoucherOrderStatusChanged,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        orderNo: order.orderNo,
        status: 'pending',
        // 商家端已收到 created，不必为同一笔单再刷一次列表
        customerOnly: true,
      }),
    );
    const createdAt =
      realtimeService.publishVoucherOrderCreated.mock.invocationCallOrder[0];
    const invalidatedAt =
      cacheInvalidatorService.invalidateMarketingCustomerDerived.mock
        .invocationCallOrder[0];
    expect(createdAt).toBeLessThan(invalidatedAt);
  });

  it('餐饮套餐落账按订单冻结的 validDaysSnapshot 起算有效期，不读取现售商品改后的 validDays', async () => {
    const cateringOrder = {
      ...order,
      usage: 'scan_ordering' as const,
      packageVersion: 2,
      validDaysSnapshot: 3,
      stockReservedQuantity: 1,
    };
    const tx = buildTx();
    tx.clubVoucherOrder.findUnique.mockResolvedValue(cateringOrder);
    tx.clubVoucherOrder.update.mockImplementation(
      (args: { data: { voucherCode: string; expiresAt: Date } }) => ({
        ...cateringOrder,
        status: 'pending',
        voucherCode: args.data.voucherCode,
        expiresAt: args.data.expiresAt,
      }),
    );
    const prisma = {
      clubVoucherOrder: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn((fn: (client: unknown) => unknown) => fn(tx)),
    };
    const paidAtMs = Date.parse('2026-12-01T00:00:00.000Z');

    await buildService(prisma).completePayment(order.id, 9900, { paidAtMs });

    expect(tx.marketingProduct.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ select: { stock: true, validDays: true } }),
    );
    expect(tx.clubVoucherOrder.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          expiresAt: new Date(paidAtMs + 3 * 24 * 60 * 60 * 1000),
        }),
      }),
    );
  });
});
