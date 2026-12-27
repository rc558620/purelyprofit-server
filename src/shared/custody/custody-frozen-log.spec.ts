// 客存库存冻结/释放台账单测：商品软删后仍留痕（快照商品名），行彻底不存在或跨店才跳过
import {
  writeCustodyFreezeLog,
  writeCustodyVoidReleaseLog,
} from './custody-frozen-log';

const STORE_ID = 7;
const PRODUCT_ID = 5;
const NOW = new Date('2026-12-27T08:00:00.000Z');

const buildClient = (options: {
  productRow: { stock: number } | null;
  frozenQtyAfter: number;
}) => {
  const productFindFirst = jest.fn().mockResolvedValue(options.productRow);
  const groupBy = jest.fn().mockResolvedValue(
    options.frozenQtyAfter > 0
      ? [
          {
            productId: PRODUCT_ID,
            _sum: { remainingQty: options.frozenQtyAfter },
          },
        ]
      : [],
  );
  const logCreate = jest.fn().mockResolvedValue({ id: 1 });
  return {
    client: {
      product: { findFirst: productFindFirst },
      custodyOrder: { groupBy },
      inventoryAdjustmentLog: { create: logCreate },
    },
    productFindFirst,
    logCreate,
  };
};

describe('custody-frozen-log 商品软删与存在性边界', () => {
  it('商品已软删（行仍存在、带 deletedAt）时，作废释放仍写台账且用存单快照商品名', async () => {
    // 软删行只是 deletedAt 非空，Prisma 去掉 deletedAt 过滤后 findFirst 仍能命中
    const { client, productFindFirst, logCreate } = buildClient({
      productRow: { stock: 10 },
      frozenQtyAfter: 2,
    });

    await writeCustodyVoidReleaseLog(client as never, {
      storeId: STORE_ID,
      productId: PRODUCT_ID,
      productName: '茅台（软删前快照名）',
      qty: 4,
      operatorStaffId: 88,
      orderNo: 'CO20261227001',
      now: NOW,
      note: '客存作废退架解冻',
    });

    expect(productFindFirst).toHaveBeenCalledWith({
      where: { id: PRODUCT_ID, storeId: STORE_ID },
      select: { stock: true },
    });
    expect(logCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        storeId: STORE_ID,
        productId: PRODUCT_ID,
        productName: '茅台（软删前快照名）',
        beforeStock: 4,
        afterStock: 8,
        delta: 4,
        adjustType: 'custody_release',
      }),
    });
  });

  it('商品已软删时，未传 physicalStock 的冻结占用同样写 custody_freeze 台账', async () => {
    const { client, logCreate } = buildClient({
      productRow: { stock: 10 },
      frozenQtyAfter: 4,
    });

    await writeCustodyFreezeLog(client as never, {
      storeId: STORE_ID,
      productId: PRODUCT_ID,
      productName: '茅台快照',
      qty: 2,
      operatorStaffId: 88,
      orderNo: 'CO20261227002',
      now: NOW,
      note: '客存存入占用',
    });

    expect(logCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        beforeStock: 8,
        afterStock: 6,
        delta: -2,
        adjustType: 'custody_freeze',
      }),
    });
  });

  it('商品行在本店彻底不存在（或商品属他店）时跳过台账，避免外键失败与串店', async () => {
    const { client, productFindFirst, logCreate } = buildClient({
      productRow: null,
      frozenQtyAfter: 0,
    });

    await writeCustodyVoidReleaseLog(client as never, {
      storeId: STORE_ID,
      productId: PRODUCT_ID,
      productName: '已物理清除商品',
      qty: 2,
      operatorStaffId: 88,
      orderNo: 'CO20261227003',
      now: NOW,
      note: '客存作废退架解冻',
    });

    expect(productFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: PRODUCT_ID, storeId: STORE_ID } }),
    );
    expect(logCreate).not.toHaveBeenCalled();
  });
});
