// 录入订单库存预留单测：只占预留（reservedQuantity），不提前累计销量/实扣库存，接单时才实扣
import { ConflictException } from '@nestjs/common';
import { ManualEntryStockService } from './manual-entry-stock.service';
import type { ManualEntryPricedItem } from './manual-entry-pricing.service';

const buildItem = (
  overrides: Partial<ManualEntryPricedItem> = {},
): ManualEntryPricedItem => ({
  menuProductId: 201,
  productName: '招牌牛肉面',
  categoryId: 1,
  categoryName: '主食',
  inventoryProductId: null,
  specOptionIds: [301],
  specNames: ['大份'],
  displayName: '招牌牛肉面（大份）',
  basePriceCents: 2000,
  unitPriceCents: 2200,
  quantity: 2,
  lineTotalCents: 4400,
  ...overrides,
});

const buildTx = () => ({
  scanOrderingMenuProduct: {
    findFirst: jest.fn().mockResolvedValue({
      id: 201,
      name: '招牌牛肉面',
      stockMode: 'finite',
      stockQuantity: 10,
      reservedQuantity: 1,
      version: 3,
    }),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
  },
  scanOrderingSpecOption: {
    findUnique: jest.fn().mockResolvedValue({
      id: 301,
      name: '大份',
      stockQuantity: 10,
      reservedQuantity: 0,
      version: 2,
    }),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
  },
  product: {
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
  },
  custodyOrder: {
    groupBy: jest.fn().mockResolvedValue([]),
  },
  $queryRaw: jest.fn().mockResolvedValue([]),
});

describe('ManualEntryStockService.reserveStock', () => {
  const service = new ManualEntryStockService();

  it('有限库存：校验可用库存后仅递增 reservedQuantity/version，不累计销量也不扣减库存', async () => {
    const tx = buildTx();

    await service.reserveStock(tx as never, 11, [buildItem()]);

    expect(tx.scanOrderingMenuProduct.updateMany).toHaveBeenCalledWith({
      where: { id: 201, version: 3 },
      data: {
        reservedQuantity: { increment: 2 },
        version: { increment: 1 },
      },
    });
    const args = tx.scanOrderingMenuProduct.updateMany.mock.calls[0][0] as {
      data: Record<string, unknown>;
    };
    expect(args.data).not.toHaveProperty('salesCount');
    expect(args.data).not.toHaveProperty('stockQuantity');
    expect(tx.scanOrderingSpecOption.updateMany).toHaveBeenCalledWith({
      where: { id: 301, version: 2 },
      data: {
        reservedQuantity: { increment: 2 },
        version: { increment: 1 },
      },
    });
  });

  it('有限库存不足抛 ConflictException 且不写任何库存', async () => {
    const tx = buildTx();
    tx.scanOrderingMenuProduct.findFirst.mockResolvedValue({
      id: 201,
      name: '招牌牛肉面',
      stockMode: 'finite',
      stockQuantity: 3,
      reservedQuantity: 2,
      version: 3,
    });

    await expect(
      service.reserveStock(tx as never, 11, [buildItem()]),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(tx.scanOrderingMenuProduct.updateMany).not.toHaveBeenCalled();
    expect(tx.scanOrderingSpecOption.updateMany).not.toHaveBeenCalled();
  });

  it('无限库存同样预留 reservedQuantity（接单时才能转实扣与销量）', async () => {
    const tx = buildTx();
    tx.scanOrderingMenuProduct.findFirst.mockResolvedValue({
      id: 201,
      name: '招牌牛肉面',
      stockMode: 'unlimited',
      stockQuantity: null,
      reservedQuantity: 0,
      version: 1,
    });

    await service.reserveStock(tx as never, 11, [buildItem()]);

    expect(tx.scanOrderingMenuProduct.updateMany).toHaveBeenCalledWith({
      where: { id: 201, version: 1 },
      data: {
        reservedQuantity: { increment: 2 },
        version: { increment: 1 },
      },
    });
  });

  it('关联商品库库存为 0：菜单库存充足也拒绝核销预留', async () => {
    const tx = buildTx();
    tx.scanOrderingMenuProduct.findFirst.mockResolvedValue({
      id: 201,
      name: '招牌牛肉面',
      stockMode: 'unlimited',
      stockQuantity: 10,
      reservedQuantity: 0,
      version: 3,
      productId: 901,
    });
    tx.$queryRaw.mockResolvedValue([{ id: 901, stock: 0 }]);

    await expect(
      service.reserveStock(tx as never, 11, [buildItem()]),
    ).rejects.toThrow('库存不足');
    expect(tx.scanOrderingMenuProduct.updateMany).not.toHaveBeenCalled();
    expect(tx.scanOrderingSpecOption.updateMany).not.toHaveBeenCalled();
  });

  it('关联商品库库存充足：先锁商品行再校验并预留，不提前扣减商品库', async () => {
    const tx = buildTx();
    tx.scanOrderingMenuProduct.findFirst.mockResolvedValue({
      id: 201,
      name: '招牌牛肉面',
      stockMode: 'unlimited',
      stockQuantity: null,
      reservedQuantity: 3,
      version: 4,
      productId: 901,
    });
    tx.$queryRaw.mockResolvedValue([{ id: 901, stock: 10 }]);

    await service.reserveStock(tx as never, 11, [buildItem()]);

    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    expect(tx.scanOrderingMenuProduct.updateMany).toHaveBeenCalledWith({
      where: { id: 201, version: 4 },
      data: {
        reservedQuantity: { increment: 2 },
        version: { increment: 1 },
      },
    });
    expect(tx.product.updateMany).not.toHaveBeenCalled();
  });

  it('关联商品库余量不足（库存扣预留后小于数量）时拒绝', async () => {
    const tx = buildTx();
    tx.scanOrderingMenuProduct.findFirst.mockResolvedValue({
      id: 201,
      name: '招牌牛肉面',
      stockMode: 'unlimited',
      stockQuantity: null,
      reservedQuantity: 4,
      version: 4,
      productId: 901,
    });
    tx.$queryRaw.mockResolvedValue([{ id: 901, stock: 5 }]);

    await expect(
      service.reserveStock(tx as never, 11, [buildItem()]),
    ).rejects.toThrow('库存不足');
    expect(tx.scanOrderingMenuProduct.updateMany).not.toHaveBeenCalled();
  });

  it('录入订单关联商品库有客存冻结量时须扣除冻结量（10 − 0 − 9 = 可用 1，不足 2 拒绝）', async () => {
    const tx = buildTx();
    tx.scanOrderingMenuProduct.findFirst.mockResolvedValue({
      id: 201,
      name: '白酒',
      stockMode: 'unlimited',
      stockQuantity: null,
      reservedQuantity: 0,
      version: 4,
      productId: 901,
    });
    tx.$queryRaw.mockResolvedValue([{ id: 901, stock: 10 }]);
    tx.custodyOrder.groupBy.mockResolvedValue([
      { productId: 901, _sum: { remainingQty: 9 } },
    ]);

    await expect(
      service.reserveStock(tx as never, 11, [buildItem({ quantity: 2 })]),
    ).rejects.toThrow('库存不足');
    expect(tx.scanOrderingMenuProduct.updateMany).not.toHaveBeenCalled();
  });

  it('售罄商品直接拒绝', async () => {
    const tx = buildTx();
    tx.scanOrderingMenuProduct.findFirst.mockResolvedValue({
      id: 201,
      name: '招牌牛肉面',
      stockMode: 'sold_out',
      stockQuantity: null,
      reservedQuantity: 0,
      version: 1,
    });

    await expect(
      service.reserveStock(tx as never, 11, [buildItem()]),
    ).rejects.toThrow('已售罄');
  });

  it('无限库存规格不占预留', async () => {
    const tx = buildTx();
    tx.scanOrderingSpecOption.findUnique.mockResolvedValue({
      id: 301,
      name: '大份',
      stockQuantity: null,
      reservedQuantity: 0,
      version: 1,
    });

    await service.reserveStock(tx as never, 11, [
      buildItem({ menuProductId: 201 }),
    ]);

    expect(tx.scanOrderingSpecOption.updateMany).not.toHaveBeenCalled();
  });

  it('并发版本抢占（影响 0 行）时抛冲突由事务回滚', async () => {
    const tx = buildTx();
    tx.scanOrderingMenuProduct.updateMany.mockResolvedValue({ count: 0 });

    await expect(
      service.reserveStock(tx as never, 11, [buildItem()]),
    ).rejects.toThrow('库存已变化');
  });

  it('同商品多行合并数量后只预留一次', async () => {
    const tx = buildTx();

    await service.reserveStock(tx as never, 11, [
      buildItem({ quantity: 2 }),
      buildItem({ quantity: 3 }),
    ]);

    expect(tx.scanOrderingMenuProduct.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.scanOrderingMenuProduct.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { reservedQuantity: { increment: 5 }, version: { increment: 1 } },
      }),
    );
    expect(tx.scanOrderingSpecOption.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { reservedQuantity: { increment: 5 }, version: { increment: 1 } },
      }),
    );
  });
});
