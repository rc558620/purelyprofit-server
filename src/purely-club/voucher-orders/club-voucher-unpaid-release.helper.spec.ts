// 未支付团购券释放：库存与积分都必须回补，且条件更新保证只回补一次
import {
  releaseUnpaidVoucherByOrderNo,
  releaseVoucherOrderReservation,
} from './club-voucher-unpaid-release.helper';

describe('club-voucher-unpaid-release', () => {
  const reservedAt = new Date('2026-11-29T00:00:00.000Z');

  const buildPrisma = (options?: {
    releaseCount?: number;
    productCount?: number;
  }) => {
    const tx = {
      clubVoucherOrder: {
        updateMany: jest
          .fn()
          .mockResolvedValue({ count: options?.releaseCount ?? 1 }),
      },
      marketingProduct: {
        updateMany: jest
          .fn()
          .mockResolvedValue({ count: options?.productCount ?? 1 }),
      },
      marketingCustomer: { update: jest.fn().mockResolvedValue({}) },
      marketingPointsRecord: { create: jest.fn().mockResolvedValue({}) },
    };
    const prisma = {
      $transaction: jest.fn(async (fn: (client: unknown) => Promise<unknown>) =>
        fn(tx),
      ),
      clubVoucherOrder: { findFirst: jest.fn() },
    };
    return { prisma, tx };
  };

  const snapshot = {
    id: 1,
    orderNo: 'VC20261129000001',
    storeId: 11,
    customerId: 3,
    productId: 21,
    productName: '双人套餐',
    stockReservedQuantity: 2,
    pointsUsed: 100,
    pointsReservedAt: reservedAt,
  };

  it('释放时同时回补库存与返还预占积分', async () => {
    const { prisma, tx } = buildPrisma();

    await expect(
      releaseVoucherOrderReservation(prisma as never, snapshot),
    ).resolves.toBe(true);

    // 条件更新消费预占标记：并发的第二个调用者必然 count=0
    expect(tx.clubVoucherOrder.updateMany).toHaveBeenCalledWith({
      where: {
        id: 1,
        status: 'unpaid',
        stockReservedQuantity: 2,
        pointsReservedAt: reservedAt,
      },
      data: {
        status: 'expired',
        stockReservedQuantity: 0,
        pointsReservedAt: null,
      },
    });
    expect(tx.marketingProduct.updateMany).toHaveBeenCalledWith({
      where: { id: 21 },
      data: { stock: { increment: 2 } },
    });
    expect(tx.marketingCustomer.update).toHaveBeenCalledWith({
      where: { id: 3 },
      data: { points: { increment: 100 } },
    });
    expect(tx.marketingPointsRecord.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ amount: 100, type: 'earn' }),
    });
  });

  it('已被其它链路释放时不再回补（幂等）', async () => {
    const { prisma, tx } = buildPrisma({ releaseCount: 0 });

    await expect(
      releaseVoucherOrderReservation(prisma as never, snapshot),
    ).resolves.toBe(false);

    expect(tx.marketingProduct.updateMany).not.toHaveBeenCalled();
    expect(tx.marketingCustomer.update).not.toHaveBeenCalled();
  });

  it('未预占积分的历史订单只回补库存，不返还积分', async () => {
    const { prisma, tx } = buildPrisma();

    await expect(
      releaseVoucherOrderReservation(prisma as never, {
        ...snapshot,
        pointsReservedAt: null,
      }),
    ).resolves.toBe(true);

    expect(tx.marketingProduct.updateMany).toHaveBeenCalled();
    expect(tx.marketingCustomer.update).not.toHaveBeenCalled();
  });

  it('商品已被删除时仍完成订单释放（不能卡在 unpaid），只留错误日志', async () => {
    const { prisma, tx } = buildPrisma({ productCount: 0 });

    await expect(
      releaseVoucherOrderReservation(prisma as never, snapshot),
    ).resolves.toBe(true);
    expect(tx.marketingCustomer.update).toHaveBeenCalled();
  });

  it('按订单号释放：订单已支付时直接跳过', async () => {
    const { prisma, tx } = buildPrisma();
    prisma.clubVoucherOrder.findFirst.mockResolvedValue({
      ...snapshot,
      status: 'pending',
    });

    await expect(
      releaseUnpaidVoucherByOrderNo(prisma as never, snapshot.orderNo),
    ).resolves.toBe(false);
    expect(tx.clubVoucherOrder.updateMany).not.toHaveBeenCalled();
  });

  it('按订单号释放：既没库存也没积分预占时不做无意义事务', async () => {
    const { prisma } = buildPrisma();
    prisma.clubVoucherOrder.findFirst.mockResolvedValue({
      ...snapshot,
      status: 'unpaid',
      stockReservedQuantity: 0,
      pointsReservedAt: null,
    });

    await expect(
      releaseUnpaidVoucherByOrderNo(prisma as never, snapshot.orderNo),
    ).resolves.toBe(false);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});
