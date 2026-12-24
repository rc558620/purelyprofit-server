// 空间套餐开台回归：锁定计费、缺失凭证拒绝、事务出库/绑定、幂等回放/异参拒绝、技师分配
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import { SpaceSessionOpenService } from './space-session-open.service';
import { buildSpacePackageOpenQuoteVersion } from './space-session-package.shared';
import { loadInventoryWriteContext } from '../../goods/inventory/inventory-stock.query';
import { applyInventoryDeductionsInTransaction } from '../../goods/inventory/inventory-stock.write';

jest.mock('../../goods/inventory/inventory-stock.query', () => ({
  loadInventoryWriteContext: jest.fn(),
}));
jest.mock('../../goods/inventory/inventory-stock.write', () => ({
  applyInventoryDeductionsInTransaction: jest.fn(),
}));

const loadContextMock = loadInventoryWriteContext as jest.Mock;
const applyDeductionsMock = applyInventoryDeductionsInTransaction as jest.Mock;
const USED_AT = new Date('2026-12-20T10:00:00.000Z');

const goodsOrder = (overrides: Record<string, unknown> = {}) => ({
  id: 123,
  orderNo: 'VO-PKG-1',
  voucherCode: 'VC-PKG-1',
  platform: 'chunlibao',
  storeId: 18,
  usage: 'space',
  status: 'pending',
  refundNo: null,
  expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
  usedSessionId: null,
  usedScanOrderId: null,
  usedAt: null,
  verifyAt: null,
  paidAmountFen: 39_800,
  quantity: 1,
  personCount: 4,
  productName: '欢聚套餐',
  packageName: '欢聚套餐',
  packageVersionId: 9,
  packageVersion: 2,
  validDaysSnapshot: 30,
  spacePolicy: 'waived',
  spaceIncludedMinutes: null,
  spaceHourlyRateFen: null,
  spaceReferencePriceFen: 0,
  spacePackageCostFen: 20_000,
  spaceUsageNotes: null,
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
      commissionServiceId: null,
      commissionServiceNameSnapshot: null,
      sortOrder: 0,
    },
  ],
  spacePackageSpaceTypes: [],
  ...overrides,
});

const quoteFor = (order: ReturnType<typeof goodsOrder>, spaceId = 7) =>
  buildSpacePackageOpenQuoteVersion({
    storeId: 18,
    voucherOrderId: order.id,
    packageVersionId: order.packageVersionId,
    packageVersion: order.packageVersion,
    spaceId,
  });

const buildSessionRecord = (orderOverrides: Record<string, unknown> = {}) => {
  const now = new Date('2026-12-20T09:00:00.000Z');
  return {
    id: 50,
    storeId: 18,
    spaceId: 7,
    reservationId: null,
    guestName: '张三',
    guestPhone: '13800138000',
    guestCount: 2,
    startTime: now,
    endTime: null,
    billingMode: 'mixed',
    hourlyRate: 6000,
    timeCost: null,
    countdownMinutes: null,
    autoCheckout: false,
    prepaidPaymentMethod: null,
    prepaidCustomerPaymentMethod: null,
    prepaidSettlementChannel: null,
    prepaidGrouponCode: null,
    prepaidGrouponPlatform: null,
    prepaidVoucherCode: null,
    prepaidVoucherPlatform: null,
    prepaidNote: null,
    prepaidAmount: null,
    prepaidVoucherFaceAmount: null,
    voucherOrderId: 123,
    packageSpacePolicy: 'included_minutes',
    packageIncludedMinutes: 180,
    packageHourlyRateFen: 6000,
    packagePaidAmountFen: 39_800,
    packageCostFen: 20_000,
    packageNameSnapshot: '欢聚套餐',
    sessionItems: [],
    itemsCost: 0,
    sessionRenewRecords: [],
    status: 'active',
    saleOrderId: null,
    createdAt: now,
    updatedAt: now,
    space: { id: 7, name: 'A02', type: { name: '小包' } },
    ...orderOverrides,
  };
};

const buildHarness = (order: ReturnType<typeof goodsOrder>) => {
  const tx = {
    $queryRaw: jest.fn(),
    clubVoucherOrder: { findUnique: jest.fn().mockResolvedValue(order) },
    space: { findUnique: jest.fn().mockResolvedValue({ deletedAt: null }) },
    spaceSession: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockImplementation((args) =>
        Promise.resolve({
          ...buildSessionRecord(),
          guestName: args.data.guestName ?? null,
          guestPhone: args.data.guestPhone ?? null,
          guestCount: args.data.guestCount ?? null,
          billingMode: args.data.billingMode,
          hourlyRate: args.data.hourlyRate,
          countdownMinutes: args.data.countdownMinutes,
          autoCheckout: args.data.autoCheckout,
          voucherOrderId: args.data.voucherOrderId,
          packageSpacePolicy: args.data.packageSpacePolicy,
          packageIncludedMinutes: args.data.packageIncludedMinutes,
          packageHourlyRateFen: args.data.packageHourlyRateFen,
          packagePaidAmountFen: args.data.packagePaidAmountFen,
          packageCostFen: args.data.packageCostFen,
          packageNameSnapshot: args.data.packageNameSnapshot,
        }),
      ),
    },
    spaceSessionPackageItem: {
      create: jest.fn().mockImplementation((args) =>
        Promise.resolve({
          id: 501,
          sessionId: 50,
          voucherOrderSpaceLineId: args.data.voucherOrderSpaceLineId,
          kind: args.data.kind,
          productId: args.data.productId,
          productNameSnapshot: args.data.productNameSnapshot,
          unitSnapshot: args.data.unitSnapshot,
          totalQuantity: args.data.totalQuantity,
          unitPriceFen: args.data.unitPriceFen,
          unitCostFen: args.data.unitCostFen,
          serviceMinutes: args.data.serviceMinutes,
          commissionServiceId: args.data.commissionServiceId,
          commissionServiceNameSnapshot:
            args.data.commissionServiceNameSnapshot,
          sortOrder: args.data.sortOrder,
          assignments: (args.data.assignments?.create ?? []).map(
            (item: Record<string, unknown>) => ({
              technicianId: item.technicianId,
              technicianNameSnapshot: item.technicianNameSnapshot,
              times: item.times,
            }),
          ),
        }),
      ),
    },
    employee: {
      findMany: jest.fn().mockResolvedValue([{ id: 8, name: '王强' }]),
    },
    product: {
      findMany: jest.fn().mockResolvedValue([{ id: 11, isActive: true }]),
    },
    spaceSessionOpenIdempotency: { create: jest.fn() },
  };
  tx.$queryRaw.mockImplementation((strings: TemplateStringsArray) => {
    const sql = Array.isArray(strings) ? strings.join('') : String(strings);
    if (sql.includes('FROM spaces')) return Promise.resolve([]);
    if (sql.includes('UPDATE club_voucher_orders')) {
      return Promise.resolve([{ usedAt: USED_AT }]);
    }
    if (sql.includes('status::text AS status')) {
      return Promise.resolve([
        {
          id: order.id,
          status: 'pending',
          usage: 'space',
          storeId: 18,
          refundNo: null,
          usedSessionId: null,
          usedScanOrderId: null,
          verifyAt: null,
          usedAt: null,
          voucherCode: 'VC-PKG-1',
          orderNo: 'VO-PKG-1',
        },
      ]);
    }
    if (sql.includes('FOR UPDATE')) return Promise.resolve([{ id: order.id }]);
    if (sql.includes('"notExpired"')) {
      return Promise.resolve([{ notExpired: true }]);
    }
    return Promise.resolve([]);
  });

  const prisma = {
    space: {
      findFirst: jest.fn().mockResolvedValue({
        id: 7,
        storeId: 18,
        name: 'A02',
        capacity: 6,
        autoCheckout: false,
        type: { id: 5, name: '小包' },
      }),
    },
    spaceSession: { findFirst: jest.fn().mockResolvedValue(null) },
    clubVoucherOrder: {
      findFirst: jest.fn().mockResolvedValue(order),
      findUnique: jest.fn().mockResolvedValue(order),
    },
    spaceSessionOpenIdempotency: {
      findUnique: jest.fn().mockResolvedValue(null),
    },
    staff: {
      findUnique: jest.fn().mockResolvedValue({
        name: '老板',
        role: 'owner',
        employeeProfile: { subAccounts: null },
      }),
    },
    store: { findUnique: jest.fn().mockResolvedValue({ ownerId: 1 }) },
    $transaction: jest.fn((callback) => Promise.resolve(callback(tx))),
  };
  const commerce = {
    ensureCanAccessStore: jest.fn().mockResolvedValue(undefined),
    findOperatorStaffIdForStore: jest.fn().mockResolvedValue(8),
    canAccessStoreWithPermission: jest.fn().mockResolvedValue(true),
  };
  const reservations = {
    ensureReservationCanBeFulfilled: jest.fn().mockResolvedValue(undefined),
  };
  const redisLock = {
    acquireLock: jest.fn().mockResolvedValue({ token: 'lock-token' }),
    releaseLock: jest.fn().mockResolvedValue(undefined),
  };
  const realtime = { publishVoucherOrderStatusChanged: jest.fn() };
  const commission = {
    buildServicesMap: jest.fn(),
    resolveTechnicianNames: jest.fn(),
    normalizeAssignments: jest.fn(),
  };
  const downgrade = {
    assertSpaceCanOpen: jest.fn().mockResolvedValue(undefined),
  };
  const cacheInvalidator = {
    invalidateSpacesReadCaches: jest.fn().mockResolvedValue(undefined),
  };
  const livePreviewPublisher = {
    publishForSession: jest.fn().mockResolvedValue(undefined),
    publishFromSessionRecord: jest.fn().mockResolvedValue(undefined),
  };
  const service = new SpaceSessionOpenService(
    prisma as never,
    commerce as never,
    reservations as never,
    redisLock as never,
    realtime as never,
    commission as never,
    downgrade as never,
    cacheInvalidator as never,
    livePreviewPublisher as never,
  );
  return {
    service,
    prisma,
    tx,
    commerce,
    realtime,
    cacheInvalidator,
    livePreviewPublisher,
  };
};

const user = {
  id: 1,
  currentMembership: {
    staffId: 8,
    storeId: 18,
    role: 'owner',
    permissions: ['*'],
  },
} as unknown as AuthenticatedUser;

const resetInventoryMock = (params?: {
  productIds?: number[];
  stock?: number;
  frozenQty?: number;
  reservedQty?: number;
}) => {
  const ids = params?.productIds ?? [11];
  const products = new Map(
    ids.map((id) => [id, { id, name: '百威啤酒', stock: params?.stock ?? 30 }]),
  );
  loadContextMock.mockReset();
  loadContextMock.mockResolvedValue({
    products,
    frozenQty: new Map(ids.map((id) => [id, params?.frozenQty ?? 0])),
    reservedQty: new Map(ids.map((id) => [id, params?.reservedQty ?? 0])),
  });
  applyDeductionsMock.mockReset();
  applyDeductionsMock.mockResolvedValue(undefined);
};

beforeEach(() => {
  resetInventoryMock();
});

describe('SpaceSessionOpenService（空间套餐）', () => {
  it('免空间费商品套餐：事务内建会话/履约行、严格出库、最终绑定与幂等落库', async () => {
    const order = goodsOrder({ spacePolicy: 'waived' });
    const { service, tx, realtime } = buildHarness(order);
    const quote = quoteFor(order);

    const result = await service.openSession(user, 7, {
      billingMode: 'items',
      prepaidVoucherCode: 'VC-PKG-1',
      voucherOrderId: 123,
      openQuoteVersion: quote,
      idempotencyKey: 'open-key-1',
      guestCount: 2,
      guestName: '张三',
      guestPhone: '13800138000',
    });

    expect(result).toMatchObject({
      id: '50',
      packageKind: 'space_fixed',
      voucherOrderId: '123',
      package: {
        voucherOrderId: '123',
        packageName: '欢聚套餐',
        spacePolicy: 'waived',
        paidAmountFen: 39_800,
        items: [
          {
            kind: 'goods',
            voucherOrderSpaceLineId: 101,
            totalQuantity: 20,
            unitPriceFen: 1000,
          },
        ],
      },
    });
    const createData = tx.spaceSession.create.mock.calls[0][0].data;
    expect(createData).toMatchObject({
      billingMode: 'items',
      hourlyRate: null,
      countdownMinutes: null,
      autoCheckout: false,
      prepaidAmount: null,
      prepaidVoucherCode: null,
      voucherOrderId: 123,
      packageSpacePolicy: 'waived',
      packagePaidAmountFen: 39_800,
      packageCostFen: 20_000,
      packageNameSnapshot: '欢聚套餐',
    });
    expect(tx.spaceSessionPackageItem.create).toHaveBeenCalledTimes(1);
    expect(applyDeductionsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        storeId: 18,
        items: [{ productId: 11, quantity: 20, productName: '百威啤酒' }],
        operatorStaffId: 8,
        adjustType: 'sale',
        relatedSpaceSessionId: 50,
        note: expect.stringContaining('券单#123/VO-PKG-1'),
      }),
    );
    const bindSqlCalls = tx.$queryRaw.mock.calls
      .map((call) => (call[0] as unknown as TemplateStringsArray).join(''))
      .filter((sql) => sql.includes('UPDATE club_voucher_orders'));
    expect(bindSqlCalls).toHaveLength(1);
    expect(bindSqlCalls[0]).toContain('statement_timestamp()');
    expect(bindSqlCalls[0]).toContain('package_version_id');
    expect(bindSqlCalls[0]).toContain('used_scan_order_id IS NULL');
    const idemArgs =
      tx.spaceSessionOpenIdempotency.create.mock.calls[0][0].data;
    expect(idemArgs).toMatchObject({
      storeId: 18,
      idempotencyKey: 'open-key-1',
      sessionId: 50,
    });
    expect(idemArgs.requestHash).toHaveLength(64);
    expect(idemArgs.responseSnapshot.package.voucherOrderId).toBe('123');
    expect(realtime.publishVoucherOrderStatusChanged).toHaveBeenCalledWith(
      expect.objectContaining({
        orderNo: 'VO-PKG-1',
        voucherCode: 'VC-PKG-1',
        status: 'used',
        usedAt: USED_AT.toISOString(),
      }),
    );
  });

  it('含时套餐锁定 mixed + 费率 + 包含分钟，改计费/缺凭证/叠加会员卡均拒绝', async () => {
    const order = goodsOrder({
      spacePolicy: 'included_minutes',
      spaceIncludedMinutes: 180,
      spaceHourlyRateFen: 6000,
    });
    const { service, tx } = buildHarness(order);
    const quote = quoteFor(order);

    const result = await service.openSession(user, 7, {
      billingMode: 'mixed',
      hourlyRate: 60,
      prepaidVoucherCode: 'VC-PKG-1',
      voucherOrderId: 123,
      openQuoteVersion: quote,
      idempotencyKey: 'open-key-mixed',
    });
    expect(result.package).toMatchObject({
      spacePolicy: 'included_minutes',
      includedMinutes: 180,
      hourlyRateFen: 6000,
    });
    expect(tx.spaceSession.create.mock.calls[0][0].data).toMatchObject({
      billingMode: 'mixed',
      hourlyRate: 6000,
      packageIncludedMinutes: 180,
      packageHourlyRateFen: 6000,
    });

    await expect(
      service.openSession(user, 7, {
        billingMode: 'timed',
        hourlyRate: 60,
        prepaidVoucherCode: 'VC-PKG-1',
        voucherOrderId: 123,
        openQuoteVersion: quote,
        idempotencyKey: 'open-key-timed',
      }),
    ).rejects.toThrow('空间套餐已锁定计费方式');

    await expect(
      service.openSession(user, 7, {
        billingMode: 'mixed',
        prepaidVoucherCode: 'VC-PKG-1',
        voucherOrderId: 123,
        idempotencyKey: 'open-key-missing-quote',
      }),
    ).rejects.toThrow('请升级收银端');

    await expect(
      service.openSession(user, 7, {
        billingMode: 'mixed',
        hourlyRate: 60,
        prepaidVoucherCode: 'VC-PKG-1',
        voucherOrderId: 123,
        openQuoteVersion: quote,
        activeCardId: 9,
        customerId: 1,
        idempotencyKey: 'open-key-card',
      }),
    ).rejects.toThrow('不支持与会员卡');

    // 旧客户端只传券码（无凭证/幂等键）也不能按普通券放行
    const oldClientHarness = buildHarness(order);
    await expect(
      oldClientHarness.service.openSession(user, 7, {
        billingMode: 'mixed',
        prepaidVoucherCode: 'VC-PKG-1',
      }),
    ).rejects.toThrow('请升级收银端');
    expect(oldClientHarness.prisma.$transaction).not.toHaveBeenCalled();
  });

  it('纯服务套餐：无实物出库，分配技师写入履约行且不自动计提', async () => {
    const serviceOrder = goodsOrder({
      spacePolicy: 'no_fee',
      spacePackageLines: [
        {
          id: 201,
          kind: 'service',
          productId: null,
          productNameSnapshot: '推拿',
          unitSnapshot: '次',
          categoryNameSnapshot: '理疗',
          imageUrlSnapshot: null,
          quantityPerPack: 1,
          purchaseQuantity: 1,
          totalQuantity: 1,
          unitOriginalPriceFen: 12_000,
          unitCostFen: null,
          lineOriginalAmountFen: 12_000,
          serviceMinutes: 40,
          commissionServiceId: 5,
          commissionServiceNameSnapshot: '推拿',
          sortOrder: 0,
        },
      ],
    });
    const { service, tx } = buildHarness(serviceOrder);
    const result = await service.openSession(user, 7, {
      billingMode: 'items',
      voucherOrderId: 123,
      openQuoteVersion: quoteFor(serviceOrder),
      idempotencyKey: 'open-key-service',
      packageServiceAssignments: [{ lineId: 201, technicianId: 8, times: 1 }],
    });
    expect(loadContextMock).not.toHaveBeenCalled();
    expect(applyDeductionsMock).not.toHaveBeenCalled();
    const itemArgs = tx.spaceSessionPackageItem.create.mock.calls[0][0].data;
    expect(itemArgs).toMatchObject({
      kind: 'service',
      voucherOrderSpaceLineId: 201,
      totalQuantity: 1,
      serviceMinutes: 40,
      commissionServiceId: 5,
      assignments: {
        create: [
          {
            technicianId: 8,
            technicianNameSnapshot: '王强',
            times: 1,
          },
        ],
      },
    });
    expect(result.package?.items[0]).toMatchObject({
      kind: 'service',
      assignments: [{ technicianId: 8, technicianName: '王强', times: 1 }],
    });
  });

  it('商品库存不足时在扣减前整笔失败并给出原因与缺口（不调用扣减）', async () => {
    const order = goodsOrder({ spacePolicy: 'waived' });
    const { service, tx } = buildHarness(order);
    resetInventoryMock({ stock: 5 });
    await expect(
      service.openSession(user, 7, {
        billingMode: 'items',
        voucherOrderId: 123,
        openQuoteVersion: quoteFor(order),
        idempotencyKey: 'open-key-shortage',
      }),
    ).rejects.toThrow('库存不足：需要 20，当前可用 5');
    expect(applyDeductionsMock).not.toHaveBeenCalled();
    expect(tx.spaceSessionOpenIdempotency.create).not.toHaveBeenCalled();
  });

  it('同键同参（即使空间已占用）回放原结果且不再执行事务/广播；同键异参拒绝', async () => {
    const order = goodsOrder({ spacePolicy: 'waived' });
    const { service, prisma, tx, realtime } = buildHarness(order);
    const first = await service.openSession(user, 7, {
      billingMode: 'items',
      voucherOrderId: 123,
      openQuoteVersion: quoteFor(order),
      idempotencyKey: 'replay-key',
      guestCount: 2,
    });
    const storedHash = tx.spaceSessionOpenIdempotency.create.mock.calls[0][0]
      .data.requestHash as string;
    prisma.spaceSessionOpenIdempotency.findUnique.mockResolvedValue({
      idempotencyKey: 'replay-key',
      requestHash: storedHash,
      responseSnapshot: first,
    });
    prisma.spaceSession.findFirst.mockResolvedValue({ id: 50 });
    (prisma.$transaction as jest.Mock).mockClear();
    realtime.publishVoucherOrderStatusChanged.mockClear();

    const replay = await service.openSession(user, 7, {
      billingMode: 'items',
      voucherOrderId: 123,
      openQuoteVersion: quoteFor(order),
      idempotencyKey: 'replay-key',
      guestCount: 2,
    });
    expect(replay).toEqual(first);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(realtime.publishVoucherOrderStatusChanged).not.toHaveBeenCalled();

    await expect(
      service.openSession(user, 7, {
        billingMode: 'items',
        voucherOrderId: 123,
        openQuoteVersion: quoteFor(order),
        idempotencyKey: 'replay-key',
        guestCount: 3,
      }),
    ).rejects.toThrow('幂等键的请求参数不一致');
  });

  it('不适用于当前空间类型时拒绝（前端伪造凭证/错类型也不放行）', async () => {
    const order = goodsOrder({
      spacePackageSpaceTypes: [
        { spaceTypeId: 99, spaceTypeNameSnapshot: '大包', sortOrder: 0 },
      ],
    });
    const { service, prisma } = buildHarness(order);
    await expect(
      service.openSession(user, 7, {
        billingMode: 'items',
        voucherOrderId: 123,
        openQuoteVersion: quoteFor(order),
        idempotencyKey: 'wrong-space-type',
      }),
    ).rejects.toThrow('不适用于当前空间类型');
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});
