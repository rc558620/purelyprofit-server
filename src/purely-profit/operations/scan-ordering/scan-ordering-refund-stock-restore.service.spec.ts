import { Test, TestingModule } from '@nestjs/testing';
import { SalesRecordRefundService } from '../sales-record/sales-record-refund.service';
import { ScanOrderingSaleOrderBridgeService } from '../../../purely-club/scan-ordering/scan-ordering-sale-order-bridge.service';
import { ScanOrderingRefundStockRestoreService } from './scan-ordering-refund-stock-restore.service';

describe('ScanOrderingRefundStockRestoreService', () => {
  let service: ScanOrderingRefundStockRestoreService;

  const tx = {
    scanOrders: {
      findUniqueOrThrow: jest.fn(),
      findUnique: jest.fn(),
    },
    scanOrderItem: {
      findMany: jest.fn(),
    },
    scanOrderingMenuProduct: {
      updateMany: jest.fn(),
    },
    scanOrderingSpecOption: {
      updateMany: jest.fn(),
    },
    product: {
      updateMany: jest.fn(),
    },
    saleOrder: {
      findUnique: jest.fn(),
    },
  };

  const salesRecordRefundService = {
    refundInTransaction: jest.fn(),
  };

  const saleOrderBridgeService = {
    createForPaidOrder: jest.fn(),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    tx.scanOrders.findUniqueOrThrow.mockResolvedValue({
      storeId: 11,
      acceptedAt: null,
      servedAt: null,
      completedAt: null,
    });
    tx.scanOrders.findUnique.mockResolvedValue({ paymentAttempts: [] });
    tx.scanOrderItem.findMany.mockResolvedValue([]);
    tx.saleOrder.findUnique.mockResolvedValue(null);
    salesRecordRefundService.refundInTransaction.mockResolvedValue(undefined);
    tx.scanOrderingMenuProduct.updateMany.mockResolvedValue({ count: 1 });
    tx.scanOrderingSpecOption.updateMany.mockResolvedValue({ count: 1 });
    tx.product.updateMany.mockResolvedValue({ count: 1 });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ScanOrderingRefundStockRestoreService,
        {
          provide: SalesRecordRefundService,
          useValue: salesRecordRefundService,
        },
        {
          provide: ScanOrderingSaleOrderBridgeService,
          useValue: saleOrderBridgeService,
        },
      ],
    }).compile();

    service = module.get<ScanOrderingRefundStockRestoreService>(
      ScanOrderingRefundStockRestoreService,
    );
  });

  it('未接单（pending_acceptance）：只释放本单预留，不触碰实际库存/销量/共用商品库存', async () => {
    tx.scanOrderItem.findMany.mockResolvedValue([
      {
        menuProductId: 201,
        quantity: 2,
        menuProduct: { productId: 901, stockMode: 'finite' },
        specs: [{ specOptionId: 301 }],
      },
    ]);

    await service.restoreReservedStock(tx as never, 1001);

    expect(tx.scanOrderingMenuProduct.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.scanOrderingMenuProduct.updateMany).toHaveBeenCalledWith({
      where: {
        id: 201,
        storeId: 11,
        reservedQuantity: { gte: 2 },
      },
      data: {
        reservedQuantity: { decrement: 2 },
        version: { increment: 1 },
      },
    });
    expect(tx.scanOrderingSpecOption.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.scanOrderingSpecOption.updateMany).toHaveBeenCalledWith({
      where: { id: 301, reservedQuantity: { gte: 2 } },
      data: {
        reservedQuantity: { decrement: 2 },
        version: { increment: 1 },
      },
    });
    expect(tx.product.updateMany).not.toHaveBeenCalled();
  });

  it('未接单释放时 reservedQuantity 不足（别单预留被误读）也不会回补实际库存', async () => {
    tx.scanOrderItem.findMany.mockResolvedValue([
      {
        menuProductId: 201,
        quantity: 2,
        menuProduct: { productId: 901, stockMode: 'finite' },
        specs: [{ specOptionId: 301 }],
      },
    ]);
    tx.scanOrderingMenuProduct.updateMany.mockResolvedValue({ count: 0 });
    tx.scanOrderingSpecOption.updateMany.mockResolvedValue({ count: 0 });

    await service.restoreReservedStock(tx as never, 1001);

    expect(tx.scanOrderingMenuProduct.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.scanOrderingSpecOption.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.product.updateMany).not.toHaveBeenCalled();
  });

  it('已接单（acceptedAt 非空）：恢复实扣菜单库存、销量与共用 Product.stock，不释放别单预留', async () => {
    tx.scanOrders.findUniqueOrThrow.mockResolvedValue({
      storeId: 11,
      acceptedAt: new Date('2026-12-15T04:00:00.000Z'),
      servedAt: null,
      completedAt: null,
    });
    tx.scanOrderItem.findMany.mockResolvedValue([
      {
        menuProductId: 201,
        quantity: 2,
        menuProduct: { productId: 901, stockMode: 'finite' },
        specs: [{ specOptionId: 301 }],
      },
    ]);

    await service.restoreReservedStock(tx as never, 1001);

    expect(tx.scanOrderingMenuProduct.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.scanOrderingMenuProduct.updateMany).toHaveBeenCalledWith({
      where: { id: 201, storeId: 11 },
      data: {
        stockQuantity: { increment: 2 },
        salesCount: { decrement: 2 },
        version: { increment: 1 },
      },
    });
    const menuArgs = tx.scanOrderingMenuProduct.updateMany.mock.calls[0][0] as {
      where: Record<string, unknown>;
    };
    expect(menuArgs.where).not.toHaveProperty('reservedQuantity');
    expect(tx.product.updateMany).toHaveBeenCalledWith({
      where: { id: 901, storeId: 11, deletedAt: null },
      data: { stock: { increment: 2 } },
    });
    expect(tx.scanOrderingSpecOption.updateMany).toHaveBeenCalledWith({
      where: { id: 301, stockQuantity: { not: null } },
      data: {
        stockQuantity: { increment: 2 },
        version: { increment: 1 },
      },
    });
  });

  it('已接单且无限库存：只恢复销量，不增加 stockQuantity，仍恢复共用商品库存', async () => {
    tx.scanOrders.findUniqueOrThrow.mockResolvedValue({
      storeId: 11,
      acceptedAt: new Date('2026-12-15T04:00:00.000Z'),
      servedAt: null,
      completedAt: null,
    });
    tx.scanOrderItem.findMany.mockResolvedValue([
      {
        menuProductId: 201,
        quantity: 3,
        menuProduct: { productId: 901, stockMode: 'unlimited' },
        specs: [],
      },
    ]);

    await service.restoreReservedStock(tx as never, 1001);

    expect(tx.scanOrderingMenuProduct.updateMany).toHaveBeenCalledWith({
      where: { id: 201, storeId: 11 },
      data: {
        salesCount: { decrement: 3 },
        version: { increment: 1 },
      },
    });
    expect(tx.product.updateMany).toHaveBeenCalledWith({
      where: { id: 901, storeId: 11, deletedAt: null },
      data: { stock: { increment: 3 } },
    });
  });

  it('已接单（制作中超时）：规格库存按订单数量聚合后归还一次', async () => {
    tx.scanOrders.findUniqueOrThrow.mockResolvedValue({
      storeId: 11,
      acceptedAt: new Date('2026-12-15T04:00:00.000Z'),
      servedAt: null,
      completedAt: null,
    });
    tx.scanOrderItem.findMany.mockResolvedValue([
      {
        menuProductId: 201,
        quantity: 2,
        menuProduct: { productId: 901, stockMode: 'finite' },
        specs: [{ specOptionId: 301 }, { specOptionId: 302 }],
      },
    ]);

    await service.restoreReservedStock(tx as never, 1001);

    expect(tx.scanOrderingSpecOption.updateMany).toHaveBeenCalledTimes(2);
    expect(tx.scanOrderingSpecOption.updateMany).toHaveBeenCalledWith({
      where: { id: 301, stockQuantity: { not: null } },
      data: {
        stockQuantity: { increment: 2 },
        version: { increment: 1 },
      },
    });
  });

  it('无商品明细时不更新任何库存', async () => {
    await service.restoreReservedStock(tx as never, 1001);

    expect(tx.scanOrderingMenuProduct.updateMany).not.toHaveBeenCalled();
    expect(tx.scanOrderingSpecOption.updateMany).not.toHaveBeenCalled();
  });

  it('销售冲销：存在标准销售单时只创建一次退款', async () => {
    tx.saleOrder.findUnique.mockResolvedValue({ id: 500 });

    await service.refundSaleOrder(tx as never, 1001);

    expect(tx.saleOrder.findUnique).toHaveBeenCalledWith({
      where: { scanOrderId: 1001 },
      select: { id: true },
    });
    expect(salesRecordRefundService.refundInTransaction).toHaveBeenCalledTimes(
      1,
    );
    expect(salesRecordRefundService.refundInTransaction).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ saleOrderId: 500 }),
    );
  });

  it('销售冲销：无标准销售单时跳过退款', async () => {
    await service.refundSaleOrder(tx as never, 1001);

    expect(salesRecordRefundService.refundInTransaction).not.toHaveBeenCalled();
  });
});
