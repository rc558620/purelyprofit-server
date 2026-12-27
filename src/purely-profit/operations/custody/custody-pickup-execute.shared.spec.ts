// 客存核销事务体单测：回归「frozen 取出不扣物理库存导致可售库存虚增」与有效期/并发边界
import { ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { executeCustodyPickupInTransaction } from './custody-pickup-execute.shared';

const NOW = new Date('2026-12-27T08:00:00.000Z');

const createTx = (
  options: { updateCount?: number; remaining?: number; stock?: number } = {},
) => {
  const updateCount = options.updateCount ?? 1;
  const remaining = options.remaining ?? 6;
  const stock = options.stock ?? 10;
  const updateMany = jest
    .fn()
    .mockResolvedValueOnce({ count: updateCount })
    .mockResolvedValueOnce({ count: 1 });
  return {
    $queryRaw: jest.fn().mockResolvedValue([{ id: 101, stock }]),
    product: {
      findFirst: jest.fn().mockResolvedValue({ stock }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    custodyOrder: {
      updateMany,
      findUniqueOrThrow: jest.fn().mockResolvedValue({
        remainingQty: remaining,
        status: remaining === 0 ? 'stored' : 'stored',
      }),
    },
    custodyPickup: { create: jest.fn().mockResolvedValue({ id: 1 }) },
    inventoryAdjustmentLog: {
      create: jest.fn().mockResolvedValue({ id: 1 }),
    },
  };
};

const buildParams = (overrides: Record<string, unknown> = {}) => ({
  order: {
    id: 55,
    stockMode: 'frozen',
    productId: 101,
    orderNo: 'CS20261227001',
    productName: '矿泉水',
    unit: '瓶',
  },
  storeId: 7,
  qty: 4,
  operatorStaffId: 88,
  operatorName: '店员小张',
  relatedOrderId: null,
  idempotencyKey: 'pickup-key-1',
  now: NOW,
  ...overrides,
});

describe('executeCustodyPickupInTransaction', () => {
  it('frozen 取出实物同步扣减 products.stock，台账记物理库存 10→6、delta=-4，余量不足 0 时不置 finished', async () => {
    const tx = createTx({ remaining: 6, stock: 10 });

    const result = await executeCustodyPickupInTransaction(
      tx as unknown as Prisma.TransactionClient,
      buildParams(),
    );

    expect(result).toEqual({ remainingQty: 6, status: 'stored' });
    // 先锁商品行，再条件扣减存单
    const orderUpdateArgs = tx.custodyOrder.updateMany.mock.calls[0][0] as {
      where: Record<string, unknown>;
    };
    expect(orderUpdateArgs.where).toEqual(
      expect.objectContaining({
        id: 55,
        storeId: 7,
        status: 'stored',
        remainingQty: { gte: 4 },
        OR: [{ expireAt: null }, { expireAt: { gt: NOW } }],
      }),
    );
    expect(tx.product.updateMany).toHaveBeenCalledWith({
      where: { id: 101, storeId: 7 },
      data: { stock: { decrement: 4 } },
    });
    expect(tx.inventoryAdjustmentLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        productId: 101,
        beforeStock: 10,
        afterStock: 6,
        delta: -4,
        adjustType: 'custody_pickup',
      }),
    });
  });

  it('frozen 剩余取完时收口 finished 状态，物理库存同步扣完', async () => {
    const tx = createTx({ remaining: 0, stock: 4 });

    const result = await executeCustodyPickupInTransaction(
      tx as unknown as Prisma.TransactionClient,
      buildParams({ qty: 4 }),
    );

    expect(result.status).toBe('finished');
    expect(tx.custodyOrder.updateMany).toHaveBeenCalledTimes(2);
    expect(tx.product.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { stock: { decrement: 4 } } }),
    );
  });

  it('历史脏数据（冻结量大于物理库存）下不把库存扣成负数，台账按真实扣减量记并在 note 说明', async () => {
    const tx = createTx({ remaining: 6, stock: 2 });

    await executeCustodyPickupInTransaction(
      tx as unknown as Prisma.TransactionClient,
      buildParams({ qty: 4 }),
    );

    expect(tx.product.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { stock: { decrement: 2 } } }),
    );
    expect(tx.inventoryAdjustmentLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        beforeStock: 2,
        afterStock: 0,
        delta: -2,
        adjustType: 'custody_pickup',
        note: expect.stringContaining('原物理库存仅 2'),
      }),
    });
  });

  it('sold 口径不触碰 products.stock 与库存台账', async () => {
    const tx = createTx({ remaining: 6, stock: 10 });

    await executeCustodyPickupInTransaction(
      tx as unknown as Prisma.TransactionClient,
      buildParams({
        order: { ...buildParams().order, stockMode: 'sold' },
      }),
    );

    expect(tx.product.updateMany).not.toHaveBeenCalled();
    expect(tx.inventoryAdjustmentLog.create).not.toHaveBeenCalled();
  });

  it('并发抢占 / 过期导致条件扣减 0 行时抛 ConflictException，不扣物理库存、不落流水', async () => {
    const tx = createTx({ updateCount: 0 });

    await expect(
      executeCustodyPickupInTransaction(
        tx as unknown as Prisma.TransactionClient,
        buildParams(),
      ),
    ).rejects.toThrow(ConflictException);

    expect(tx.custodyPickup.create).not.toHaveBeenCalled();
    expect(tx.product.updateMany).not.toHaveBeenCalled();
    expect(tx.inventoryAdjustmentLog.create).not.toHaveBeenCalled();
  });
});
