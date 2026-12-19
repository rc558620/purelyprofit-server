// 纯利宝餐饮团购券核销服务单测：入参守卫、事务内重验与映射、条件绑定与失败归因
import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../../../../prisma/prisma.service';
import type { CommerceAccessService } from '../../../commerce/commerce-access.service';
import type { StoreBusinessCapabilityService } from '../../../stores/store-business-capability.service';
import type { AuthenticatedUser } from '../../../auth/strategies/jwt.strategy';
import { ManualEntryVoucherService } from './manual-entry-voucher.service';
import { ManualEntryVoucherRedemptionService } from './manual-entry-voucher-redemption.service';
import { MANUAL_ENTRY_VOUCHER_ERROR_CODE } from './manual-entry-voucher.errors';
import {
  buildManualEntryVoucherMenuProducts,
  buildManualEntryVoucherTestOrder,
  expectManualEntryVoucherError,
  STORE_ID,
} from './manual-entry-voucher.test-helpers';
import {
  buildManualEntryVoucherQuoteVersion,
  calculateManualEntryVoucherAmounts,
  expandManualEntryVoucherItems,
  type ManualEntryVoucherOrderRecord,
} from './manual-entry-voucher.helper';
import { assertManualEntryVoucherCreateFields } from './manual-entry-voucher-redemption.helper';
import type { CreateManualEntryOrderDto } from './dto/manual-entry.dto';

const buildCreateDto = (
  overrides: Partial<CreateManualEntryOrderDto> = {},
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

const buildExpectedQuoteVersion = (
  order: ManualEntryVoucherOrderRecord,
): string => {
  const items = expandManualEntryVoucherItems(order);
  const amounts = calculateManualEntryVoucherAmounts(order, items);
  return buildManualEntryVoucherQuoteVersion({
    storeId: STORE_ID,
    order,
    items,
    amounts,
  });
};

const createHarness = (
  options: {
    order?: ManualEntryVoucherOrderRecord | null;
    updateCount?: number;
  } = {},
) => {
  const order =
    options.order === undefined
      ? buildManualEntryVoucherTestOrder()
      : options.order;
  const prisma = {
    clubVoucherOrder: {
      findFirst: jest.fn().mockResolvedValue(order),
      updateMany: jest
        .fn()
        .mockResolvedValue({ count: options.updateCount ?? 1 }),
    },
    scanOrderingMenuProduct: {
      findMany: jest
        .fn()
        .mockResolvedValue(buildManualEntryVoucherMenuProducts()),
    },
    staff: {
      findUnique: jest.fn().mockResolvedValue(null),
    },
    store: {
      findUnique: jest.fn().mockResolvedValue(null),
    },
  };
  const commerceAccessService = {
    findOperatorStaffIdForStore: jest.fn().mockResolvedValue(null),
  };
  const capabilityService = {
    ensureCateringStore: jest.fn().mockResolvedValue(undefined),
  };
  const voucherService = new ManualEntryVoucherService(
    prisma as unknown as PrismaService,
    commerceAccessService as unknown as CommerceAccessService,
    capabilityService as unknown as StoreBusinessCapabilityService,
  );
  const service = new ManualEntryVoucherRedemptionService(
    prisma as unknown as PrismaService,
    voucherService,
    commerceAccessService as unknown as CommerceAccessService,
  );
  return { service, prisma, commerceAccessService };
};

const asTx = (client: unknown): Prisma.TransactionClient =>
  client as Prisma.TransactionClient;

describe('assertManualEntryVoucherCreateFields', () => {
  it('合法渠道组合放行', () => {
    expect(() =>
      assertManualEntryVoucherCreateFields(buildCreateDto()),
    ).not.toThrow();
  });

  it.each([
    ['diningMode 非堂食', { diningMode: 'platform' }],
    ['paymentMethod 非平台结算', { paymentMethod: 'cash' }],
  ])('%s → CHANNEL_INVALID', (_name, overrides) => {
    let caught: unknown;
    try {
      assertManualEntryVoucherCreateFields(
        buildCreateDto(overrides as Partial<CreateManualEntryOrderDto>),
      );
    } catch (error) {
      caught = error;
    }
    expect((caught as BadRequestException).getResponse()).toMatchObject({
      code: MANUAL_ENTRY_VOUCHER_ERROR_CODE.CHANNEL_INVALID,
    });
  });

  it('手填券面金额与平台单号均被拒绝', () => {
    const expectCode = (
      overrides: Partial<CreateManualEntryOrderDto>,
    ): void => {
      let caught: unknown;
      try {
        assertManualEntryVoucherCreateFields(buildCreateDto(overrides));
      } catch (error) {
        caught = error;
      }
      expect((caught as BadRequestException).getResponse()).toMatchObject({
        code: MANUAL_ENTRY_VOUCHER_ERROR_CODE.FIELD_OVERRIDE_NOT_ALLOWED,
      });
    };
    expectCode({ voucherAmount: 88 });
    expectCode({ externalOrderNo: 'EXT-001' });
  });
});

describe('ManualEntryVoucherRedemptionService.prepare', () => {
  it('事务内重验券并按冻结快照生成明细、金额与核销元数据', async () => {
    const { service, prisma } = createHarness();
    const order = buildManualEntryVoucherTestOrder();

    const prepared = await service.prepare(
      asTx(prisma),
      STORE_ID,
      buildCreateDto({ quoteVersion: buildExpectedQuoteVersion(order) }),
    );

    expect(prepared.order.id).toBe(501);
    expect(prepared.amounts).toEqual({
      itemsTotalCents: 12800,
      discountCents: 4000,
      payableCents: 8800,
    });
    expect(prepared.pricedItems).toHaveLength(2);
    expect(prepared.pricedItems[0]).toMatchObject({
      menuProductId: 12,
      productName: '招牌牛肉面',
      categoryId: null,
      categoryName: '主食',
      specOptionIds: [11],
      specNames: ['大份'],
      specExtraPricesCents: [0],
      displayName: '招牌牛肉面（大份）',
      basePriceCents: 2200,
      unitPriceCents: 2200,
      quantity: 4,
      lineTotalCents: 8800,
      sortOrder: 0,
    });
    expect(prepared.metadata).toEqual({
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
      voucherDiscountItems: [
        { label: '会员等级折扣 8折', amountFen: 2000, isStrikethrough: false },
        { label: '活动折扣 8.2折', amountFen: 1800, isStrikethrough: true },
      ],
    });
    // prepare 用传入的事务客户端读券与查菜单，而不是主库实例
    expect(prisma.clubVoucherOrder.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { voucherCode: '123456789012' },
      }),
    );
    expect(prisma.scanOrderingMenuProduct.findMany).toHaveBeenCalled();
  });

  it('明细与套餐快照不一致时拒绝', async () => {
    const { service, prisma } = createHarness();
    const order = buildManualEntryVoucherTestOrder();
    await expectManualEntryVoucherError(
      service.prepare(
        asTx(prisma),
        STORE_ID,
        buildCreateDto({
          items: [
            { productId: 12, specOptionIds: [11], quantity: 3 },
            { productId: 13, specOptionIds: [21], quantity: 4 },
          ],
          quoteVersion: buildExpectedQuoteVersion(order),
        }),
      ),
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.ITEMS_MISMATCH,
    );
  });

  it('缺少报价版本或报价版本失效时拒绝（防止使用过期报价建单）', async () => {
    const { service, prisma } = createHarness();
    await expectManualEntryVoucherError(
      service.prepare(
        asTx(prisma),
        STORE_ID,
        buildCreateDto({ quoteVersion: undefined }),
      ),
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.QUOTE_VERSION_REQUIRED,
    );
    await expectManualEntryVoucherError(
      service.prepare(
        asTx(prisma),
        STORE_ID,
        buildCreateDto({ quoteVersion: 'v1:stale' }),
      ),
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.QUOTE_VERSION_INVALID,
    );
  });
});

describe('ManualEntryVoucherRedemptionService.redeem', () => {
  const operator = { staffId: 3, name: '店长小李', role: 'manager' } as const;
  const future = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const baseLatest = {
    storeId: STORE_ID,
    platform: 'chunlibao',
    usage: 'scan_ordering',
    status: 'pending',
    verifyAt: null,
    refundNo: null,
    expiresAt: future,
    usedSessionId: null,
    usedScanOrderId: null,
    packageVersionId: 9,
    packageVersion: 2,
  };

  it('条件更新绑定券：写 used/usedAt/usedStoreId/点餐单/经办人，不写 verifyAt 与 usedSessionId', async () => {
    const { service, prisma } = createHarness();
    const order = buildManualEntryVoucherTestOrder();

    const result = await service.redeem(asTx(prisma), {
      order,
      storeId: STORE_ID,
      scanOrderId: 77,
      operator,
    });

    expect(prisma.clubVoucherOrder.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: 501,
          voucherCode: '123456789012',
          storeId: STORE_ID,
          platform: 'chunlibao',
          usage: 'scan_ordering',
          refundNo: null,
          usedSessionId: null,
          usedScanOrderId: null,
          packageVersionId: 9,
          packageVersion: 2,
          AND: [
            {
              OR: [
                { status: 'pending' },
                { status: 'used', verifyAt: { not: null } },
              ],
            },
            {
              OR: [
                { expiresAt: null },
                { expiresAt: { gt: expect.any(Date) as Date } },
              ],
            },
          ],
        }),
        data: {
          status: 'used',
          usedAt: expect.any(Date) as Date,
          usedStoreId: STORE_ID,
          usedScanOrderId: 77,
          usedByStaffId: 3,
          usedByStaffName: '店长小李',
          usedByStaffRole: 'manager',
        },
      }),
    );
    const updateArgs = prisma.clubVoucherOrder.updateMany.mock.calls[0][0] as {
      data: Record<string, unknown>;
    };
    expect(updateArgs.data).not.toHaveProperty('verifyAt');
    expect(updateArgs.data).not.toHaveProperty('usedSessionId');
    expect(result.voucherCode).toBe('123456789012');
    expect(result.usedAt).toBeInstanceOf(Date);
  });

  it.each([
    [
      '已退款（优先于退款占位）',
      { status: 'refunded', refundNo: 'RF-1' },
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.REFUNDED,
    ],
    [
      '退款占位中',
      { status: 'pending', refundNo: 'RF-2' },
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.REFUNDING,
    ],
    ['已使用状态', { status: 'used' }, MANUAL_ENTRY_VOUCHER_ERROR_CODE.USED],
    [
      '已绑定点餐单',
      { status: 'pending', usedScanOrderId: 88 },
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.USED,
    ],
    [
      '已绑定空间会话',
      { status: 'pending', usedSessionId: 7 },
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.USED,
    ],
    [
      '已过期状态',
      { status: 'expired' },
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.EXPIRED,
    ],
    [
      '有效期已过但状态仍 pending',
      { expiresAt: new Date(Date.now() - 1000) },
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.EXPIRED,
    ],
    [
      '未支付券不可核销',
      { status: 'unpaid' },
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.UNPAID,
    ],
    [
      '套餐版本变化导致报价失效',
      { packageVersionId: 10 },
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.QUOTE_VERSION_INVALID,
    ],
    [
      '跨店券不可绑定',
      { storeId: 2 },
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.STORE_MISMATCH,
    ],
  ])(
    '条件更新抢占失败（%s）时按最新券行给出准确错误',
    async (_name, latest, code) => {
      const { service, prisma } = createHarness({ updateCount: 0 });
      prisma.clubVoucherOrder.findFirst.mockResolvedValue({
        ...baseLatest,
        ...latest,
      });
      const order = buildManualEntryVoucherTestOrder();

      await expectManualEntryVoucherError(
        service.redeem(asTx(prisma), {
          order,
          storeId: STORE_ID,
          scanOrderId: 77,
          operator,
        }),
        code,
      );
    },
  );

  it('用户端已自助核销（used + verifyAt）未绑定点餐单的券可在录单时完成核销绑定', async () => {
    const { service, prisma } = createHarness();
    const order = buildManualEntryVoucherTestOrder({
      status: 'used',
      verifyAt: new Date('2026-12-16T12:00:00.000Z'),
    });

    const result = await service.redeem(asTx(prisma), {
      order,
      storeId: STORE_ID,
      scanOrderId: 77,
      operator,
    });

    expect(prisma.clubVoucherOrder.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          AND: [
            {
              OR: [
                { status: 'pending' },
                { status: 'used', verifyAt: { not: null } },
              ],
            },
            {
              OR: [
                { expiresAt: null },
                { expiresAt: { gt: expect.any(Date) as Date } },
              ],
            },
          ],
        }),
        data: expect.objectContaining({
          status: 'used',
          usedScanOrderId: 77,
          usedAt: expect.any(Date) as Date,
        }),
      }),
    );
    expect(result.voucherCode).toBe('123456789012');
  });

  it('抢占失败且券记录不存在时返回 404 NOT_FOUND', async () => {
    const { service, prisma } = createHarness({ updateCount: 0 });
    prisma.clubVoucherOrder.findFirst.mockResolvedValue(null);
    const order = buildManualEntryVoucherTestOrder();

    await expect(
      service.redeem(asTx(prisma), {
        order,
        storeId: STORE_ID,
        scanOrderId: 77,
        operator,
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('解析操作员快照：子账号店长角色与员工姓名快照', async () => {
    const { service, prisma, commerceAccessService } = createHarness();
    commerceAccessService.findOperatorStaffIdForStore.mockResolvedValue(1);
    prisma.staff.findUnique.mockResolvedValue({
      name: '店长小李',
      role: 'staff',
      employeeProfile: { subAccounts: { role: 'manager' } },
    });
    prisma.store.findUnique.mockResolvedValue({ ownerId: 2 });

    const snapshot = await service.resolveOperator(
      { id: 9 } as AuthenticatedUser,
      STORE_ID,
    );

    expect(snapshot).toEqual({
      staffId: 1,
      name: '店长小李',
      role: 'manager',
    });
  });
});
