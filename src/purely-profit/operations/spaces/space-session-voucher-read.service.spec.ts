// 空间会话读券回归：套餐冻结快照回填、锁定计费、目标空间适用性、只读库存检查与普通券兼容
import { SpaceSessionVoucherReadService } from './space-session-voucher-read.service';
import { buildSpacePackageOpenQuoteVersion } from './space-session-package.shared';

const HOUR = 60 * 60 * 1000;

const buildOrder = (overrides: Record<string, unknown> = {}) => ({
  id: 123,
  orderNo: 'VO-PKG-1',
  voucherCode: 'VC-PKG-1',
  platform: 'chunlibao',
  storeId: 18,
  customerId: null,
  productId: 30,
  productName: '欢聚套餐',
  personCount: 4,
  guestName: '张先生',
  guestPhone: '13800138000',
  guestType: 'member',
  paidAmountFen: 39_800,
  status: 'pending',
  usedSessionId: null,
  usedScanOrderId: null,
  usedAt: null,
  verifyAt: null,
  expiresAt: new Date(Date.now() + 24 * HOUR),
  refundNo: null,
  quantity: 1,
  usage: 'space',
  packageVersionId: 9,
  packageVersion: 2,
  packageName: '欢聚套餐',
  validDaysSnapshot: 30,
  spacePolicy: 'waived',
  spaceIncludedMinutes: null,
  spaceHourlyRateFen: null,
  spaceReferencePriceFen: 0,
  spacePackageCostFen: 20_000,
  spaceUsageNotes: '请提前到店',
  ...overrides,
});

const buildSnapshot = (overrides: Record<string, unknown> = {}) => ({
  ...buildOrder(),
  spacePackageLines: [
    {
      id: 101,
      kind: 'goods',
      productId: 11,
      productNameSnapshot: '百威啤酒',
      unitSnapshot: '瓶',
      categoryNameSnapshot: '酒水',
      imageUrlSnapshot: null,
      quantityPerPack: 20,
      purchaseQuantity: 1,
      totalQuantity: 20,
      unitOriginalPriceFen: 1000,
      unitCostFen: 800,
      lineOriginalAmountFen: 20_000,
      serviceMinutes: null,
      commissionServiceId: 5,
      commissionServiceNameSnapshot: '推拿',
      sortOrder: 0,
    },
  ],
  spacePackageSpaceTypes: [
    { spaceTypeId: 5, spaceTypeNameSnapshot: '小包', sortOrder: 0 },
  ],
  ...overrides,
});

const buildHarness = (params: {
  order?: Record<string, unknown>;
  snapshot?: Record<string, unknown> | null;
}) => {
  const prisma = {
    clubVoucherOrder: {
      findFirst: jest.fn().mockResolvedValue(params.order ?? buildOrder()),
      findUnique: jest
        .fn()
        .mockResolvedValue(
          params.snapshot === undefined ? buildSnapshot() : params.snapshot,
        ),
    },
    marketingCustomer: { findUnique: jest.fn().mockResolvedValue(null) },
    marketingProduct: {
      findUnique: jest.fn().mockResolvedValue({
        type: 'voucher',
        billingMode: 'items',
        hourlyRate: null,
        countdownMinutes: null,
        countdownPrice: null,
        autoCheckout: false,
      }),
    },
    space: {
      findFirst: jest.fn().mockResolvedValue({
        id: 7,
        storeId: 18,
        typeId: 5,
        capacity: 6,
        name: 'A02',
        type: { id: 5, name: '小包' },
      }),
    },
    product: {
      findMany: jest
        .fn()
        .mockResolvedValue([
          { id: 11, storeId: 18, stock: 30, isActive: true, deletedAt: null },
        ]),
    },
    custodyOrder: { groupBy: jest.fn().mockResolvedValue([]) },
    scanOrderingMenuProduct: { findMany: jest.fn().mockResolvedValue([]) },
  };
  const commerce = {
    resolveSingleStoreId: jest.fn().mockResolvedValue(18),
    canAccessStoreWithPermission: jest.fn().mockResolvedValue(false),
  };
  const service = new SpaceSessionVoucherReadService(
    prisma as never,
    commerce as never,
  );
  return { service, prisma, commerce };
};

const user = { id: 1 } as never;

describe('SpaceSessionVoucherReadService（空间套餐）', () => {
  it('返回冻结明细、锁定计费、适用性与绑定目标空间的 openQuoteVersion，且不暴露成本/提成配置', async () => {
    const { service, prisma, commerce } = buildHarness({});
    commerce.canAccessStoreWithPermission.mockResolvedValue(false);
    prisma.product.findMany.mockResolvedValue([
      { id: 11, storeId: 18, stock: 30, isActive: true, deletedAt: null },
    ]);

    const result = await service.readVoucher(user, 'VC-PKG-1', 7);

    expect(result).toMatchObject({
      packageKind: 'space_fixed',
      voucherOrderId: 123,
      orderNo: 'VO-PKG-1',
      faceAmountFen: 39_800,
      billingLocked: true,
      billing: {
        billingMode: 'items',
        hourlyRateFen: null,
        countdownMinutes: null,
        countdownPriceFen: null,
        autoCheckout: false,
      },
      applicability: { spaceId: 7, applicable: true, issues: [] },
      feasibility: { feasible: true, issues: [] },
    });
    expect(result.openQuoteVersion).toBe(
      buildSpacePackageOpenQuoteVersion({
        storeId: 18,
        voucherOrderId: 123,
        packageVersionId: 9,
        packageVersion: 2,
        spaceId: 7,
      }),
    );
    expect(result.spacePackage).toMatchObject({
      packageName: '欢聚套餐',
      spacePolicy: 'waived',
      spacePolicyLabel: '本次免空间费',
      originalAmountFen: 20_000,
      applicableSpaceTypes: [{ spaceTypeId: '5', name: '小包' }],
    });
    expect(result.spacePackage?.lines[0]).toMatchObject({
      lineId: 101,
      kind: 'goods',
      productId: '11',
      totalQuantity: 20,
      unitOriginalPriceFen: 1000,
    });
    expect(result.spacePackage?.lines[0].commissionServiceId).toBeUndefined();
    expect(result.spacePackage?.lines[0].commissionServiceName).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain('unitCost');
    // 读券不触碰商品库存写路径
    expect(prisma.product.findMany).toHaveBeenCalledTimes(1);
  });

  it('有 commission:view 时返回关联提成服务配置；目标空间类型不适用/容量不足给出不可用原因', async () => {
    const { service, prisma, commerce } = buildHarness({
      order: buildOrder({ personCount: 8 }),
      snapshot: buildSnapshot({ personCount: 8 }),
    });
    commerce.canAccessStoreWithPermission.mockResolvedValue(true);
    prisma.space.findFirst.mockResolvedValue({
      id: 7,
      storeId: 18,
      typeId: 6,
      capacity: 4,
      name: 'A02',
      type: { id: 6, name: '中包' },
    });

    const result = await service.readVoucher(user, 'VC-PKG-1', 7);
    expect(result.spacePackage?.lines[0].commissionServiceId).toBe(5);
    expect(result.applicability).toMatchObject({
      applicable: false,
      issues: expect.arrayContaining([
        expect.objectContaining({ kind: 'space_type_not_applicable' }),
        expect.objectContaining({ kind: 'capacity_exceeded' }),
      ]),
    });
  });

  it('缺货只读检查给出缺口；快照规则缺失直接报错不退化普通券', async () => {
    const { service, prisma } = buildHarness({});
    prisma.product.findMany.mockResolvedValue([
      { id: 11, storeId: 18, stock: 5, isActive: true, deletedAt: null },
    ]);
    const shortage = await service.readVoucher(user, 'VC-PKG-1');
    expect(shortage.feasibility).toEqual({
      feasible: false,
      issues: [
        expect.objectContaining({
          kind: 'goods_stock_shortage',
          requiredQuantity: 20,
          availableStock: 5,
        }),
      ],
    });
    expect(shortage.openQuoteVersion).toBeNull();
    expect(shortage.applicability).toBeNull();

    const invalid = buildHarness({
      snapshot: buildSnapshot({ spacePolicy: null }),
    });
    await expect(invalid.service.readVoucher(user, 'VC-PKG-1')).rejects.toThrow(
      '套餐内容信息缺失或异常，请联系门店处理',
    );
  });

  it('读券可履约按可用库存口径：扣除客存冻结量与扫码点餐预留量', async () => {
    const { service, prisma } = buildHarness({});
    prisma.custodyOrder.groupBy.mockResolvedValue([
      { productId: 11, _sum: { remainingQty: 9 } },
    ]);
    prisma.scanOrderingMenuProduct.findMany.mockResolvedValue([
      { productId: 11, reservedQuantity: 2 },
    ]);

    const result = await service.readVoucher(user, 'VC-PKG-1');

    expect(result.feasibility).toEqual({
      feasible: false,
      issues: [
        expect.objectContaining({
          kind: 'goods_stock_shortage',
          requiredQuantity: 20,
          availableStock: 19,
        }),
      ],
    });
  });

  it('普通空间券优先读取券单冻结计费配置，不随商品转换后配置变化', async () => {
    const { service, prisma } = buildHarness({
      order: buildOrder({
        packageVersionId: null,
        packageVersion: null,
        packageName: null,
        spacePolicy: null,
        billingModeSnapshot: 'timed',
        hourlyRateSnapshot: 6000,
        countdownMinutesSnapshot: null,
        countdownPriceSnapshot: null,
        autoCheckoutSnapshot: false,
      }),
    });
    prisma.marketingProduct.findUnique.mockResolvedValue({
      type: 'voucher',
      usage: 'space',
      packageVersion: 2,
      billingMode: 'items',
      hourlyRate: null,
      countdownMinutes: null,
      countdownPrice: null,
      autoCheckout: false,
    });

    const result = await service.readVoucher(user, 'VC-PKG-1');

    expect(result.packageKind).toBe('none');
    expect(result.billing).toEqual({
      billingMode: 'timed',
      hourlyRateFen: 6000,
      countdownMinutes: null,
      countdownPriceFen: null,
      autoCheckout: false,
    });
  });

  it('商品已转套餐且历史普通券无计费快照时标记 billingMissing 要求人工确认', async () => {
    const { service, prisma } = buildHarness({
      order: buildOrder({
        packageVersionId: null,
        packageVersion: null,
        packageName: null,
        spacePolicy: null,
        billingModeSnapshot: null,
        hourlyRateSnapshot: null,
        countdownMinutesSnapshot: null,
        countdownPriceSnapshot: null,
        autoCheckoutSnapshot: null,
      }),
    });
    prisma.marketingProduct.findUnique.mockResolvedValue({
      type: 'voucher',
      usage: 'space',
      packageVersion: 2,
      billingMode: 'items',
      hourlyRate: null,
      countdownMinutes: null,
      countdownPrice: null,
      autoCheckout: false,
    });

    const result = await service.readVoucher(user, 'VC-PKG-1');

    expect(result.packageKind).toBe('none');
    expect(result.billing).toBeUndefined();
    expect(result.billingMissing).toBe(true);
  });

  it('普通空间券（无套餐版本）沿用原计费配置且 packageKind=none', async () => {
    const { service, prisma } = buildHarness({
      order: buildOrder({
        packageVersionId: null,
        packageVersion: null,
        packageName: null,
        spacePolicy: null,
      }),
    });
    prisma.marketingProduct.findUnique.mockResolvedValue({
      type: 'voucher',
      billingMode: 'countdown',
      hourlyRate: 2000,
      countdownMinutes: 60,
      countdownPrice: 2000,
      autoCheckout: false,
    });

    const result = await service.readVoucher(user, 'VC-PKG-1');
    expect(result.packageKind).toBe('none');
    expect(result.billing).toEqual({
      billingMode: 'countdown',
      hourlyRateFen: 2000,
      countdownMinutes: 60,
      countdownPriceFen: 2000,
      autoCheckout: false,
    });
  });
});
