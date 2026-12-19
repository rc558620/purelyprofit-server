// 录入订单落库服务单测：纯利宝券核销快照写入 ScanOrders/明细/规格/状态历史并关联幂等结果
import { ScanOrderStatus } from '@prisma/client';
import type { Prisma } from '@prisma/client';
import type { ScanOrderingPickupNumberService } from '../../../../purely-club/scan-ordering/scan-ordering-pickup-number.service';
import { ManualEntryScanOrderWriter } from './manual-entry-scan-order-writer.service';
import type { ManualEntryIdempotencyService } from './manual-entry-idempotency.service';
import type { CreateManualEntryOrderDto } from './dto/manual-entry.dto';

const createHarness = () => {
  const pickupService = {
    assignForPaidOrder: jest.fn().mockResolvedValue({
      pickupNumber: 3,
      pickupNumberLabel: '003',
    }),
  };
  const idempotencyService = {
    markSucceeded: jest.fn().mockResolvedValue(undefined),
  };
  const writer = new ManualEntryScanOrderWriter(
    pickupService as unknown as ScanOrderingPickupNumberService,
    idempotencyService as unknown as ManualEntryIdempotencyService,
  );
  return { writer, pickupService, idempotencyService };
};

const buildVoucherTx = () => {
  const tx = {
    $executeRaw: jest.fn().mockResolvedValue(0),
    scanOrders: {
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn().mockResolvedValue({
        id: 77,
        version: 0,
        orderNo: '#M-20261215-001',
        payableAmount: 8800,
        createdAt: new Date('2026-12-15T12:00:00.000Z'),
      }),
    },
    scanOrderItem: { create: jest.fn().mockResolvedValue({ id: 1 }) },
    scanOrderStatusHistory: {
      create: jest.fn().mockResolvedValue({ id: 1 }),
    },
  };
  return tx;
};

const buildVoucherDto = (): CreateManualEntryOrderDto =>
  ({
    items: [
      { productId: 12, specOptionIds: [11], quantity: 4 },
      { productId: 13, specOptionIds: [21], quantity: 4 },
    ],
    diningMode: 'dineIn',
    paymentMethod: 'platform',
    sourceChannel: 'chunlibao',
    grouponCode: '1234 5678 9012',
    quoteVersion: 'v1:quote',
    tableId: 1,
    guestCount: 2,
    customerPhone: '13900139000',
    remark: '少辣',
  }) as CreateManualEntryOrderDto;

describe('ManualEntryScanOrderWriter.create 纯利宝核销单', () => {
  it('写入待接单已支付手工单、套餐展开明细/规格快照、券核销元数据与状态历史', async () => {
    const { writer, pickupService, idempotencyService } = createHarness();
    const tx = buildVoucherTx();

    const result = await writer.create(
      tx as unknown as Prisma.TransactionClient,
      {
        storeId: 1,
        actorId: 9,
        dto: buildVoucherDto(),
        idempotencyKey: 'key-12345678',
        pricedItems: [
          {
            menuProductId: 12,
            productName: '招牌牛肉面',
            categoryId: null,
            categoryName: '主食',
            imageUrl: 'https://img.example/noodle.png',
            sortOrder: 1,
            inventoryProductId: null,
            specOptionIds: [11],
            specNames: ['大份'],
            specExtraPricesCents: [200],
            displayName: '招牌牛肉面（大份）',
            basePriceCents: 2000,
            unitPriceCents: 2200,
            quantity: 4,
            lineTotalCents: 8800,
          },
        ],
        amounts: {
          itemsTotalCents: 12800,
          discountCents: 4000,
          payableCents: 8800,
        },
        voucher: {
          voucherOrderId: 501,
          voucherOrderNo: 'VO202612150001',
          voucherCode: '123456789012',
          voucherPlatform: 'chunlibao',
          voucherVersion: 'v1:501:9:2',
          packageVersionId: 9,
          packageVersion: 2,
          packageName: '双人套餐',
          purchaseQuantity: 2,
          packageOriginalAmountFen: 12800,
          packageDiscountAmountFen: 4000,
          voucherPaidAmountFen: 8800,
          fulfillmentSalesFen: 8800,
          inStoreReceivableFen: 0,
        },
      },
    );

    expect(tx.scanOrders.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          storeId: 1,
          orderNo: expect.stringMatching(/^#M-\d{8}-001$/),
          tableId: 1,
          sessionId: null,
          guestCount: 2,
          remark: '少辣',
          manualEntry: true,
          status: ScanOrderStatus.pending_acceptance,
          paymentStatus: 'paid',
          fulfillmentStatus: 'preparing',
          itemOriginalAmount: 12800,
          orderDiscountAmount: 4000,
          payableAmount: 8800,
          paidAmount: 8800,
          manualEntryMetadata: expect.objectContaining({
            diningMode: 'dineIn',
            paymentMethod: 'platform',
            sourceChannel: 'chunlibao',
            grouponCode: '123456789012',
            voucherOrderId: 501,
            voucherOrderNo: 'VO202612150001',
            voucherPlatform: 'chunlibao',
            voucherVersion: 'v1:501:9:2',
            packageVersionId: 9,
            packageVersion: 2,
            packageName: '双人套餐',
            purchaseQuantity: 2,
            packageOriginalAmountFen: 12800,
            packageDiscountAmountFen: 4000,
            voucherPaidAmountFen: 8800,
            fulfillmentSalesFen: 8800,
            inStoreReceivableFen: 0,
            guestCount: 2,
          }),
        }),
      }),
    );
    const orderCreateArgs = tx.scanOrders.create.mock.calls[0][0] as {
      data: { manualEntryMetadata: Record<string, unknown> };
    };
    // 纯利宝券归属以券单为准，不采用手填手机号写入订单元数据
    expect(orderCreateArgs.data.manualEntryMetadata).not.toHaveProperty(
      'customerPhone',
    );
    expect(orderCreateArgs.data.manualEntryMetadata).not.toHaveProperty(
      'externalOrderNo',
    );
    expect(orderCreateArgs.data.manualEntryMetadata).not.toHaveProperty(
      'voucherAmount',
    );

    expect(tx.scanOrderItem.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          orderId: 77,
          storeId: 1,
          menuProductId: 12,
          productNameSnapshot: '招牌牛肉面',
          productImageUrlSnapshot: 'https://img.example/noodle.png',
          categoryNameSnapshot: '主食',
          quantity: 4,
          basePriceSnapshot: 2000,
          unitPriceAmount: 2200,
          lineTotalAmount: 8800,
          payableLineAmount: 8800,
          sortOrder: 1,
          specs: {
            create: [
              {
                specOptionId: 11,
                specOptionNameSnapshot: '大份',
                extraPriceSnapshot: 200,
              },
            ],
          },
        }),
      }),
    );
    expect(tx.scanOrderStatusHistory.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          orderId: 77,
          storeId: 1,
          fromStatus: 'pending_acceptance',
          toStatus: 'pending_acceptance',
          operatorType: 'merchant',
          operatorId: 9,
        }),
      }),
    );
    expect(pickupService.assignForPaidOrder).toHaveBeenCalledWith(
      tx,
      77,
      1,
      expect.any(Number) as number,
    );
    expect(idempotencyService.markSucceeded).toHaveBeenCalledWith(
      tx,
      9,
      'key-12345678',
      expect.objectContaining({
        orderId: 77,
        orderNo: '#M-20261215-001',
        payableAmountCents: 8800,
      }),
    );
    expect(result).toMatchObject({
      id: 77,
      version: 0,
      orderNo: '#M-20261215-001',
      payableAmount: 8800,
      pickupNumber: 3,
      pickupNumberLabel: '003',
    });
  });

  const buildNormalCreateInput = (
    dtoOverrides: Partial<CreateManualEntryOrderDto>,
  ) => ({
    storeId: 1,
    actorId: 9,
    dto: {
      items: [{ productId: 12, quantity: 1 }],
      diningMode: 'dineIn',
      paymentMethod: 'cash',
      sourceChannel: 'meituan',
      tableId: 1,
      ...dtoOverrides,
    } as CreateManualEntryOrderDto,
    idempotencyKey: 'key-12345678',
    pricedItems: [
      {
        menuProductId: 12,
        productName: '招牌牛肉面',
        categoryId: null,
        categoryName: '主食',
        imageUrl: null,
        sortOrder: 1,
        inventoryProductId: null,
        specOptionIds: [],
        specNames: [],
        specExtraPricesCents: [],
        displayName: '招牌牛肉面',
        basePriceCents: 1000,
        unitPriceCents: 1000,
        quantity: 1,
        lineTotalCents: 1000,
      },
    ],
    amounts: { itemsTotalCents: 1000, discountCents: 0, payableCents: 1000 },
  });

  it('现金/微信/支付宝/刷卡录入单不落来源渠道（历史前端会残留 sourceChannel）', async () => {
    const { writer } = createHarness();
    const tx = buildVoucherTx();

    await writer.create(
      tx as unknown as Prisma.TransactionClient,
      buildNormalCreateInput({ paymentMethod: 'cash' }),
    );

    const orderCreateArgs = tx.scanOrders.create.mock.calls[0][0] as {
      data: { manualEntryMetadata: Record<string, unknown> };
    };
    expect(orderCreateArgs.data.manualEntryMetadata).toMatchObject({
      diningMode: 'dineIn',
      paymentMethod: 'cash',
    });
    expect(orderCreateArgs.data.manualEntryMetadata).not.toHaveProperty(
      'sourceChannel',
    );
  });

  it('平台结算录入单保留来源渠道（团购/外卖）', async () => {
    const { writer } = createHarness();
    const tx = buildVoucherTx();

    await writer.create(
      tx as unknown as Prisma.TransactionClient,
      buildNormalCreateInput({
        paymentMethod: 'platform',
        sourceChannel: 'meituanVoucher',
      }),
    );

    const orderCreateArgs = tx.scanOrders.create.mock.calls[0][0] as {
      data: { manualEntryMetadata: Record<string, unknown> };
    };
    expect(orderCreateArgs.data.manualEntryMetadata).toMatchObject({
      paymentMethod: 'platform',
      sourceChannel: 'meituanVoucher',
    });
  });
});
