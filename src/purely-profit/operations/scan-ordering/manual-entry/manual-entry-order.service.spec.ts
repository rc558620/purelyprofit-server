// 录入订单编排服务单测：含券预览路由、纯利宝核销建单事务、幂等回放与失败回滚
import { ConflictException, ForbiddenException } from '@nestjs/common';
import type { PrismaService } from '../../../../prisma/prisma.service';
import type { CommerceAccessService } from '../../../commerce/commerce-access.service';
import type { StoreBusinessCapabilityService } from '../../../stores/store-business-capability.service';
import type { AuthenticatedUser } from '../../../auth/strategies/jwt.strategy';
import { ManualEntryOrderService } from './manual-entry-order.service';
import type {
  ManualEntryPricingService,
  ManualEntryPricedItem,
} from './manual-entry-pricing.service';
import type { ManualEntryStockService } from './manual-entry-stock.service';
import type { ScanOrderingRealtimeService } from '../../../../purely-club/scan-ordering/scan-ordering-realtime.service';
import type { MembershipDowngradeService } from '../../../member/platform-membership/membership-downgrade.service';
import type { ManualEntryIdempotencyService } from './manual-entry-idempotency.service';
import type { ManualEntryOrderValidator } from './manual-entry-order-validator.service';
import type { ManualEntryScanOrderWriter } from './manual-entry-scan-order-writer.service';
import type { ManualEntryVoucherService } from './manual-entry-voucher.service';
import type { ManualEntryVoucherRedemptionService } from './manual-entry-voucher-redemption.service';
import type { ManualEntryVoucherRedemptionMetadata } from './manual-entry-voucher-redemption.helper';
import { assertManualEntryVoucherCreateFields } from './manual-entry-voucher-redemption.helper';
import {
  MANUAL_ENTRY_VOUCHER_ERROR_CODE,
  badVoucherRequest,
} from './manual-entry-voucher.errors';
import type {
  CreateManualEntryOrderDto,
  ManualEntryPreviewDto,
} from './dto/manual-entry.dto';

const user = { id: 9 } as AuthenticatedUser;

const preparedPricedItems: ManualEntryPricedItem[] = [
  {
    menuProductId: 12,
    productName: '招牌牛肉面',
    categoryId: null,
    categoryName: '主食',
    inventoryProductId: null,
    specOptionIds: [11],
    specNames: ['大份'],
    specExtraPricesCents: [0],
    displayName: '招牌牛肉面（大份）',
    basePriceCents: 2200,
    unitPriceCents: 2200,
    quantity: 4,
    lineTotalCents: 8800,
    sortOrder: 0,
    imageUrl: null,
  },
];

const buildMetadata = (): ManualEntryVoucherRedemptionMetadata => ({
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
});

const buildCreatedOrder = () => ({
  id: 77,
  version: 0,
  orderNo: '#M-20261215-001',
  payableAmount: 8800,
  createdAt: new Date('2026-12-15T12:00:00.000Z'),
  pickupNumber: 3,
  pickupNumberLabel: '003',
});

const createHarness = () => {
  const pricingService = {
    priceItems: jest.fn(),
    calculateAmounts: jest.fn(),
    toPreviewResponse: jest.fn(),
  };
  const voucherService = { previewVoucher: jest.fn() };
  const stockService = { reserveStock: jest.fn().mockResolvedValue(undefined) };
  const realtimeService = {
    publishOrderCreated: jest.fn(),
    publishVoucherOrderStatusChanged: jest.fn(),
  };
  const downgradeService = {
    consumeManualEntryQuota: jest.fn().mockResolvedValue(true),
    releaseManualEntryQuota: jest.fn().mockResolvedValue(undefined),
  };
  const idempotencyService = {
    ensureValidKey: jest.fn().mockReturnValue('key-12345678'),
    hashRequest: jest.fn().mockReturnValue('hash-1'),
    find: jest.fn().mockResolvedValue(null),
    ensureSameRequest: jest.fn(
      (record: { requestHash: string }, requestHash: string) => {
        if (record.requestHash !== requestHash) {
          throw new ConflictException(
            '幂等键已被其他录入请求使用，请刷新后重试',
          );
        }
      },
    ),
    resolveExistingResponse: jest.fn(),
    claim: jest.fn().mockResolvedValue(undefined),
  };
  const validator = {
    validate: jest.fn().mockResolvedValue(undefined),
  };
  const writer = {
    create: jest.fn().mockResolvedValue(buildCreatedOrder()),
  };
  const voucherRedemptionService = {
    assertVoucherCreateFields: jest.fn((dto: CreateManualEntryOrderDto) =>
      assertManualEntryVoucherCreateFields(dto),
    ),
    resolveOperator: jest.fn().mockResolvedValue({
      staffId: 3,
      name: '店长小李',
      role: 'manager',
    }),
    prepare: jest.fn(),
    redeem: jest.fn(),
  };
  const capabilityService = {
    ensureCateringStore: jest.fn().mockResolvedValue(undefined),
  };
  const commerceAccessService = {
    resolveSingleStoreId: jest.fn().mockResolvedValue(1),
  };
  const tx = { id: 'tx-client' };
  const prisma = {
    scanOrderingTable: { findUnique: jest.fn().mockResolvedValue(null) },
    $transaction: jest.fn(
      async (callback: (client: unknown) => unknown) => await callback(tx),
    ),
  };
  const service = new ManualEntryOrderService(
    prisma as unknown as PrismaService,
    commerceAccessService as unknown as CommerceAccessService,
    pricingService as unknown as ManualEntryPricingService,
    stockService as unknown as ManualEntryStockService,
    realtimeService as unknown as ScanOrderingRealtimeService,
    downgradeService as unknown as MembershipDowngradeService,
    idempotencyService as unknown as ManualEntryIdempotencyService,
    validator as unknown as ManualEntryOrderValidator,
    writer as unknown as ManualEntryScanOrderWriter,
    capabilityService as unknown as StoreBusinessCapabilityService,
    voucherService as unknown as ManualEntryVoucherService,
    voucherRedemptionService as unknown as ManualEntryVoucherRedemptionService,
  );
  return {
    service,
    prisma,
    tx,
    pricingService,
    voucherService,
    stockService,
    realtimeService,
    downgradeService,
    idempotencyService,
    validator,
    writer,
    voucherRedemptionService,
    capabilityService,
    commerceAccessService,
  };
};

const buildPreviewDto = (
  overrides: Partial<ManualEntryPreviewDto> = {},
): ManualEntryPreviewDto => ({
  items: [{ productId: 12, specOptionIds: [11], quantity: 4 }],
  paymentMethod: 'platform',
  ...overrides,
});

const buildVoucherCreateDto = (
  overrides: Record<string, unknown> = {},
): CreateManualEntryOrderDto =>
  ({
    items: [
      { productId: 12, specOptionIds: [11], quantity: 4 },
      { productId: 13, specOptionIds: [21], quantity: 4 },
    ],
    diningMode: 'dineIn',
    paymentMethod: 'platform',
    sourceChannel: 'chunlibao',
    grouponCode: '123456789012',
    quoteVersion: 'v1:quote',
    tableId: 1,
    ...overrides,
  }) as CreateManualEntryOrderDto;

const expectVoucherCode = async (
  promise: Promise<unknown>,
  code: string,
): Promise<void> => {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  const response = (
    caught as { getResponse?: () => { code?: string } }
  ).getResponse?.();
  expect(response?.code).toBe(code);
};

describe('ManualEntryOrderService.preview', () => {
  it('纯利宝渠道路由到券服务，不触碰普通定价', async () => {
    const { service, voucherService, pricingService, capabilityService } =
      createHarness();
    const dto = buildPreviewDto({
      diningMode: 'dineIn',
      sourceChannel: 'chunlibao',
      grouponCode: '123456789012',
    });
    voucherService.previewVoucher.mockResolvedValue({
      items: [],
      itemsTotal: 0,
      discountAmount: 0,
      payableAmount: 0,
      voucherQuote: { quoteVersion: 'v1:test' },
    });

    const result = await service.preview(user, dto);

    expect(capabilityService.ensureCateringStore).toHaveBeenCalledWith(user);
    expect(voucherService.previewVoucher).toHaveBeenCalledWith(1, dto);
    expect(pricingService.priceItems).not.toHaveBeenCalled();
    expect(result.voucherQuote).toEqual({ quoteVersion: 'v1:test' });
  });

  it('普通平台结算预览沿用原定价链路', async () => {
    const { service, voucherService, pricingService } = createHarness();
    const pricedItems = [{ menuProductId: 12 }];
    const amounts = {
      itemsTotalCents: 1000,
      discountCents: 0,
      payableCents: 1000,
    };
    const response = {
      items: [],
      itemsTotal: 10,
      discountAmount: 0,
      payableAmount: 10,
    };
    pricingService.priceItems.mockResolvedValue(pricedItems);
    pricingService.calculateAmounts.mockReturnValue(amounts);
    pricingService.toPreviewResponse.mockReturnValue(response);
    const dto = buildPreviewDto({
      paymentMethod: 'platform',
      sourceChannel: 'meituanVoucher',
      voucherAmount: 10,
    });

    const result = await service.preview(user, dto);

    expect(voucherService.previewVoucher).not.toHaveBeenCalled();
    expect(pricingService.calculateAmounts).toHaveBeenCalledWith(
      pricedItems,
      'platform',
      10,
    );
    expect(result).toEqual(response);
  });

  it('服务层同样校验餐饮业态：非餐饮门店直接拒绝', async () => {
    const { service, capabilityService, pricingService, voucherService } =
      createHarness();
    capabilityService.ensureCateringStore.mockRejectedValue(
      new ForbiddenException('该功能仅适用于餐饮门店'),
    );

    await expect(
      service.preview(user, buildPreviewDto()),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(pricingService.priceItems).not.toHaveBeenCalled();
    expect(voucherService.previewVoucher).not.toHaveBeenCalled();
  });
});

describe('ManualEntryOrderService.create 纯利宝核销建单', () => {
  const setupPreparedVoucher = (
    harness: ReturnType<typeof createHarness>,
  ): void => {
    const metadata = buildMetadata();
    harness.voucherRedemptionService.prepare.mockResolvedValue({
      order: {
        id: 501,
        orderNo: 'VO202612150001',
        voucherCode: '123456789012',
        packageVersionId: 9,
        packageVersion: 2,
      },
      pricedItems: preparedPricedItems,
      amounts: {
        itemsTotalCents: 12800,
        discountCents: 4000,
        payableCents: 8800,
      },
      metadata,
    });
    harness.voucherRedemptionService.redeem.mockResolvedValue({
      usedAt: new Date('2026-12-15T12:00:00.000Z'),
      voucherCode: '123456789012',
    });
  };

  it.each([
    [
      '渠道组合不合法被拒绝且不预占额度',
      { diningMode: 'platform' },
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.CHANNEL_INVALID,
    ],
    [
      '手填券面金额被拒绝',
      { voucherAmount: 88 },
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.FIELD_OVERRIDE_NOT_ALLOWED,
    ],
    [
      '手填平台单号被拒绝',
      { externalOrderNo: 'EXT-1' },
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.FIELD_OVERRIDE_NOT_ALLOWED,
    ],
  ])('%s', async (_name, overrides, code) => {
    const { service, downgradeService, voucherRedemptionService } =
      createHarness();
    await expectVoucherCode(
      service.create(user, 'key-12345678', buildVoucherCreateDto(overrides)),
      code,
    );
    expect(
      voucherRedemptionService.assertVoucherCreateFields,
    ).toHaveBeenCalled();
    expect(downgradeService.consumeManualEntryQuota).not.toHaveBeenCalled();
  });

  it('先确认账号与门店再查幂等；同键同请求成功回放，不读券也不预占额度', async () => {
    const {
      service,
      commerceAccessService,
      capabilityService,
      idempotencyService,
      downgradeService,
      voucherRedemptionService,
      prisma,
    } = createHarness();
    idempotencyService.find.mockResolvedValue({
      requestHash: 'hash-1',
      resourceId: 77,
      status: 'succeeded',
    });
    idempotencyService.resolveExistingResponse.mockResolvedValue({
      orderId: 77,
      orderNo: '#M-20261215-001',
      payableAmount: 88,
      createdAt: 1000,
    });

    const result = await service.create(
      user,
      'key-12345678',
      buildVoucherCreateDto(),
    );

    expect(capabilityService.ensureCateringStore).toHaveBeenCalledWith(user);
    expect(
      commerceAccessService.resolveSingleStoreId.mock.invocationCallOrder[0],
    ).toBeLessThan(idempotencyService.find.mock.invocationCallOrder[0]);
    expect(idempotencyService.resolveExistingResponse).toHaveBeenCalledWith(77);
    expect(downgradeService.consumeManualEntryQuota).not.toHaveBeenCalled();
    expect(voucherRedemptionService.prepare).not.toHaveBeenCalled();
    expect(voucherRedemptionService.redeem).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(result).toEqual({
      orderId: 77,
      orderNo: '#M-20261215-001',
      payableAmount: 88,
      createdAt: 1000,
    });
  });

  it('同键变参拒绝，不读取券也不预占额度', async () => {
    const {
      service,
      idempotencyService,
      downgradeService,
      voucherRedemptionService,
    } = createHarness();
    idempotencyService.find.mockResolvedValue({
      requestHash: 'hash-other',
      resourceId: 77,
    });

    await expect(
      service.create(user, 'key-12345678', buildVoucherCreateDto()),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(idempotencyService.resolveExistingResponse).not.toHaveBeenCalled();
    expect(downgradeService.consumeManualEntryQuota).not.toHaveBeenCalled();
    expect(voucherRedemptionService.prepare).not.toHaveBeenCalled();
  });

  it('同一事务内按序完成占位、重验券/报价/桌台、预留库存、建单与条件绑定券', async () => {
    const harness = createHarness();
    setupPreparedVoucher(harness);
    const {
      service,
      prisma,
      tx,
      idempotencyService,
      voucherRedemptionService,
      validator,
      stockService,
      writer,
      downgradeService,
      realtimeService,
    } = harness;

    const result = await service.create(
      user,
      'key-12345678',
      buildVoucherCreateDto(),
    );

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(downgradeService.consumeManualEntryQuota).toHaveBeenCalledWith(1);
    expect(voucherRedemptionService.resolveOperator).toHaveBeenCalledWith(
      user,
      1,
    );
    expect(idempotencyService.claim).toHaveBeenCalledWith(
      tx,
      user.id,
      'key-12345678',
      'hash-1',
    );
    expect(voucherRedemptionService.prepare).toHaveBeenCalledWith(
      tx,
      1,
      expect.objectContaining({ sourceChannel: 'chunlibao' }),
    );
    expect(validator.validate).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ sourceChannel: 'chunlibao' }),
      tx,
    );
    expect(stockService.reserveStock).toHaveBeenCalledWith(
      tx,
      1,
      preparedPricedItems,
    );
    expect(writer.create).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        storeId: 1,
        actorId: user.id,
        idempotencyKey: 'key-12345678',
        pricedItems: preparedPricedItems,
        amounts: {
          itemsTotalCents: 12800,
          discountCents: 4000,
          payableCents: 8800,
        },
        voucher: buildMetadata(),
      }),
    );
    expect(voucherRedemptionService.redeem).toHaveBeenCalledWith(tx, {
      order: expect.objectContaining({ id: 501 }),
      storeId: 1,
      scanOrderId: 77,
      operator: { staffId: 3, name: '店长小李', role: 'manager' },
    });
    expect(idempotencyService.claim.mock.invocationCallOrder[0]).toBeLessThan(
      voucherRedemptionService.prepare.mock.invocationCallOrder[0],
    );
    expect(
      voucherRedemptionService.prepare.mock.invocationCallOrder[0],
    ).toBeLessThan(validator.validate.mock.invocationCallOrder[0]);
    expect(validator.validate.mock.invocationCallOrder[0]).toBeLessThan(
      stockService.reserveStock.mock.invocationCallOrder[0],
    );
    expect(stockService.reserveStock.mock.invocationCallOrder[0]).toBeLessThan(
      writer.create.mock.invocationCallOrder[0],
    );
    expect(writer.create.mock.invocationCallOrder[0]).toBeLessThan(
      voucherRedemptionService.redeem.mock.invocationCallOrder[0],
    );
    expect(downgradeService.releaseManualEntryQuota).not.toHaveBeenCalled();
    expect(realtimeService.publishOrderCreated).toHaveBeenCalledWith(
      expect.objectContaining({
        storeId: 1,
        orderId: 77,
        sessionId: null,
        status: 'pending_acceptance',
        paymentStatus: 'paid',
        fulfillmentStatus: 'preparing',
        amountFen: 8800,
      }),
    );
    expect(
      realtimeService.publishVoucherOrderStatusChanged,
    ).toHaveBeenCalledWith({
      storeId: 1,
      orderNo: 'VO202612150001',
      voucherCode: '123456789012',
      status: 'used',
      usedAt: '2026-12-15T12:00:00.000Z',
    });
    expect(result).toEqual({
      orderId: 77,
      orderNo: '#M-20261215-001',
      payableAmount: 88,
      createdAt: new Date('2026-12-15T12:00:00.000Z').getTime(),
    });
  });

  it('核销绑定失败（并发抢券/退款占位）时归还额度且不推送任何实时事件', async () => {
    const harness = createHarness();
    setupPreparedVoucher(harness);
    harness.voucherRedemptionService.redeem.mockRejectedValue(
      badVoucherRequest(
        MANUAL_ENTRY_VOUCHER_ERROR_CODE.USED,
        '该团购券已使用，无法重复核销',
      ),
    );
    const { service, downgradeService, realtimeService, idempotencyService } =
      harness;

    await expectVoucherCode(
      service.create(user, 'key-12345678', buildVoucherCreateDto()),
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.USED,
    );
    expect(downgradeService.releaseManualEntryQuota).toHaveBeenCalledWith(1);
    expect(realtimeService.publishOrderCreated).not.toHaveBeenCalled();
    expect(
      realtimeService.publishVoucherOrderStatusChanged,
    ).not.toHaveBeenCalled();
    // 回滚后没有幂等成功记录，保留原错误
    expect(idempotencyService.find).toHaveBeenCalledTimes(2);
  });

  it('并发同键撞幂等占位时回放已成功结果，不重复核销', async () => {
    const harness = createHarness();
    setupPreparedVoucher(harness);
    harness.idempotencyService.find
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        requestHash: 'hash-1',
        resourceId: 77,
        status: 'succeeded',
      });
    harness.idempotencyService.resolveExistingResponse.mockResolvedValue({
      orderId: 77,
      orderNo: '#M-20261215-001',
      payableAmount: 88,
      createdAt: 1000,
    });
    harness.idempotencyService.claim.mockRejectedValue(
      new Error('duplicate idempotency record'),
    );
    const { service, downgradeService, voucherRedemptionService } = harness;

    const result = await service.create(
      user,
      'key-12345678',
      buildVoucherCreateDto(),
    );

    expect(result.orderId).toBe(77);
    expect(downgradeService.releaseManualEntryQuota).toHaveBeenCalledWith(1);
    expect(voucherRedemptionService.redeem).not.toHaveBeenCalled();
    expect(
      harness.idempotencyService.resolveExistingResponse,
    ).toHaveBeenCalledWith(77);
  });

  it('普通录单回归：不触碰券核销链路，仍按原定价与落库流程建单', async () => {
    const harness = createHarness();
    const pricedItems = [{ menuProductId: 12 }];
    const amounts = {
      itemsTotalCents: 1000,
      discountCents: 0,
      payableCents: 1000,
    };
    harness.pricingService.priceItems.mockResolvedValue(pricedItems);
    harness.pricingService.calculateAmounts.mockReturnValue(amounts);
    harness.writer.create.mockResolvedValue({
      ...buildCreatedOrder(),
      orderNo: '#M-20261215-002',
      payableAmount: 1000,
    });
    const dto = buildVoucherCreateDto({
      diningMode: 'dineIn',
      paymentMethod: 'platform',
      sourceChannel: 'meituanVoucher',
      voucherAmount: 10,
    });
    const {
      service,
      validator,
      pricingService,
      stockService,
      writer,
      voucherRedemptionService,
      realtimeService,
      tx,
      prisma,
    } = harness;

    const result = await service.create(user, 'key-12345678', dto);

    expect(validator.validate).toHaveBeenCalledWith(1, dto);
    expect(pricingService.priceItems).toHaveBeenCalledWith(1, dto.items);
    expect(stockService.reserveStock).toHaveBeenCalledWith(tx, 1, pricedItems);
    expect(writer.create).toHaveBeenCalledWith(
      tx,
      expect.not.objectContaining({ voucher: expect.anything() }),
    );
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(voucherRedemptionService.prepare).not.toHaveBeenCalled();
    expect(voucherRedemptionService.redeem).not.toHaveBeenCalled();
    expect(
      realtimeService.publishVoucherOrderStatusChanged,
    ).not.toHaveBeenCalled();
    expect(result.payableAmount).toBe(10);
  });
});
