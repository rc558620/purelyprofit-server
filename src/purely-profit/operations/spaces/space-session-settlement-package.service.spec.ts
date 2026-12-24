import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '../../../prisma/prisma.service';
import { CacheInvalidatorService } from '../../../redis/invalidator';
import { RedisService } from '../../../redis/redis.service';
import { SalesRecordService } from '../sales-record/sales-record.service';
import { SpaceSessionSaleOrderService } from './space-session-sale-order.service';
import { SpaceSessionSettlementService } from './space-session-settlement.service';
import { SpaceReservationsStateService } from './space-reservations-state.service';
import { MarketingConsumptionLinkService } from '../../marketing/marketing-consumption-link.service';
import { CommissionCoreService } from '../commission/commission-core.service';
import { ScanOrderingRealtimeService } from '../../../purely-club/scan-ordering/scan-ordering-realtime.service';
import { SpaceCareRecordWriterService } from './space-care-record-writer.service';
import { buildSpaceSessionSettlement } from './space-session-settlement.shared';
import type { SpaceSessionSettlementRecord } from './space-sessions.types';
import {
  createSalesOrderResponse,
  createSpaceCheckoutAt,
  createSpaceSessionRecord,
  createSpaceTestUser,
  createSpaceTransactionClient,
} from './space-session.spec-helpers';

const PACKAGE_ITEMS = [
  {
    id: 11,
    sessionId: 9,
    voucherOrderSpaceLineId: 101,
    kind: 'service',
    productId: null,
    productNameSnapshot: '针灸',
    unitSnapshot: '次',
    totalQuantity: 1,
    unitPriceFen: 3000,
    unitCostFen: null,
    serviceMinutes: 30,
    commissionServiceId: 1,
    commissionServiceNameSnapshot: '针灸',
    sortOrder: 0,
    assignments: [
      {
        technicianId: 8,
        technicianNameSnapshot: '技师甲',
        times: 1,
      },
    ],
  },
  {
    id: 12,
    sessionId: 9,
    voucherOrderSpaceLineId: 102,
    kind: 'service',
    productId: null,
    productNameSnapshot: '按摩',
    unitSnapshot: '次',
    totalQuantity: 2,
    unitPriceFen: 5000,
    unitCostFen: null,
    serviceMinutes: 40,
    commissionServiceId: 2,
    commissionServiceNameSnapshot: '按摩',
    sortOrder: 1,
    assignments: [
      {
        technicianId: 9,
        technicianNameSnapshot: '技师乙',
        times: 2,
      },
    ],
  },
];

const makePackageSession = (): SpaceSessionSettlementRecord => ({
  ...createSpaceSessionRecord(),
  billingMode: 'items' as const,
  hourlyRate: null,
  voucherOrderId: 501,
  packageSpacePolicy: 'waived',
  packageIncludedMinutes: null,
  packageHourlyRateFen: null,
  packagePaidAmountFen: 39800,
  packageCostFen: 12000,
  packageNameSnapshot: '欢享理疗套餐',
  commissionAssignments: null,
  sessionItems: [],
});

describe('SpaceSessionSettlementService — 空间套餐结账', () => {
  let service: SpaceSessionSettlementService;
  const transactionClient = createSpaceTransactionClient();
  const prismaService = {
    $transaction: jest.fn(),
    clubVoucherOrder: { findFirst: jest.fn() },
  };
  const salesRecordService = { create: jest.fn() };
  const cacheInvalidatorService = {
    invalidateSalesDerived: jest.fn(),
    invalidateSpacesReadCaches: jest.fn(),
  };
  const redisClient = { set: jest.fn(), eval: jest.fn() };
  const redisService = {
    getClient: jest.fn(() => redisClient),
    del: jest.fn().mockResolvedValue(undefined),
    getJson: jest.fn().mockResolvedValue(null),
    setJson: jest.fn().mockResolvedValue(undefined),
  };
  const reservationsStateService = {
    cancelMatchedReservationAfterCheckout: jest.fn().mockResolvedValue(null),
    resolveReservationBackStatus: jest.fn().mockResolvedValue('idle'),
  };
  const marketingConsumptionLinkService = {
    linkSpaceSettlementConsumption: jest.fn().mockResolvedValue(undefined),
    invalidateMarketingDerived: jest.fn().mockResolvedValue(undefined),
  };
  const servicesMap = {
    defaultByServiceId: new Map([
      [1, 1000],
      [2, 500],
    ]),
    overridesByServiceId: new Map<number, Map<number, number>>(),
    nameByServiceId: new Map([
      [1, '针灸'],
      [2, '按摩'],
    ]),
    openableServiceIds: new Set([1, 2]),
  };
  const commissionCoreService = {
    buildServicesMap: jest.fn().mockResolvedValue(servicesMap),
    resolveServiceCommission: jest.fn(
      (_map: unknown, serviceId: number, _techId: number) =>
        servicesMap.defaultByServiceId.get(serviceId) ?? 0,
    ),
    recomputeAssignments: jest.fn(),
    createSettledRecords: jest.fn().mockResolvedValue(undefined),
  };
  const careRecordWriterService = {
    writeAfterSettlement: jest
      .fn()
      .mockResolvedValue({ status: 'created', customerId: 55, seq: 1 }),
  };
  const realtimeService = { publishSpaceSessionSettled: jest.fn() };

  beforeEach(async () => {
    jest.clearAllMocks();
    cacheInvalidatorService.invalidateSalesDerived.mockResolvedValue(undefined);
    cacheInvalidatorService.invalidateSpacesReadCaches.mockResolvedValue(
      undefined,
    );
    redisClient.set.mockResolvedValue('OK');
    redisClient.eval.mockResolvedValue(1);
    prismaService.$transaction.mockImplementation(
      async (
        callback: (client: typeof transactionClient) => Promise<unknown>,
      ) => callback(transactionClient),
    );
    salesRecordService.create.mockResolvedValue({
      ...createSalesOrderResponse(),
      totalRevenue: 398,
    });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SpaceSessionSettlementService,
        { provide: PrismaService, useValue: prismaService },
        { provide: SalesRecordService, useValue: salesRecordService },
        {
          provide: SpaceSessionSaleOrderService,
          useFactory: () =>
            new SpaceSessionSaleOrderService(salesRecordService as never),
        },
        { provide: CacheInvalidatorService, useValue: cacheInvalidatorService },
        { provide: RedisService, useValue: redisService },
        {
          provide: SpaceReservationsStateService,
          useValue: reservationsStateService,
        },
        {
          provide: MarketingConsumptionLinkService,
          useValue: marketingConsumptionLinkService,
        },
        { provide: CommissionCoreService, useValue: commissionCoreService },
        {
          provide: SpaceCareRecordWriterService,
          useValue: careRecordWriterService,
        },
        { provide: ScanOrderingRealtimeService, useValue: realtimeService },
      ],
    }).compile();
    service = module.get(SpaceSessionSettlementService);
  });

  const arrangePackageSettlement = (session: SpaceSessionSettlementRecord) => {
    transactionClient.$queryRaw.mockResolvedValue(undefined);
    transactionClient.spaceSession.findUnique.mockResolvedValue({
      status: 'active',
      updatedAt: session.updatedAt,
      reservationId: session.reservationId,
      guestName: session.guestName,
      guestPhone: session.guestPhone,
      startTime: session.startTime,
      spaceId: session.spaceId,
      customerId: null,
      activeCardId: null,
      voucherOrderId: session.voucherOrderId,
      packageSpacePolicy: session.packageSpacePolicy,
      packageIncludedMinutes: session.packageIncludedMinutes,
      packageHourlyRateFen: session.packageHourlyRateFen,
      packagePaidAmountFen: session.packagePaidAmountFen,
      packageCostFen: session.packageCostFen,
      packageNameSnapshot: session.packageNameSnapshot,
    });
    transactionClient.space.findUnique.mockResolvedValue({
      id: 7,
      enableDirtyRoom: true,
    });
    transactionClient.spaceSessionItem.findMany.mockResolvedValue([]);
    transactionClient.spaceSessionRenewRecord.findMany.mockResolvedValue([]);
    transactionClient.spaceSessionPackageItem.findMany.mockResolvedValue(
      PACKAGE_ITEMS,
    );
    transactionClient.spaceSession.update.mockResolvedValue({
      ...session,
      status: 'settled',
      saleOrderId: 12,
      packageItems: PACKAGE_ITEMS,
      commissionAssignments: null,
    });
    transactionClient.spaceReservation.findMany.mockResolvedValue([]);
    transactionClient.spaceReservation.findFirst.mockResolvedValue(null);
  };

  it('套餐结账：销售单落父行/已付行/空间费，提成按分配聚合一次，库存流水回填并写护理档案', async () => {
    const user = createSpaceTestUser();
    const session = makePackageSession();
    const checkoutAt = createSpaceCheckoutAt();
    arrangePackageSettlement(session);
    const settlement = buildSpaceSessionSettlement({
      session,
      checkoutAt,
      payload: {},
      items: [],
      renewRecords: [],
    });

    await service.settleSession(user, {
      session,
      checkoutAt,
      paymentMethod: 'wechat',
      settlement,
      renewRecords: [],
    });

    expect(salesRecordService.create).toHaveBeenCalledWith(
      user,
      expect.objectContaining({
        items: expect.arrayContaining([
          expect.objectContaining({
            productId: 'SYS_PACKAGE_CONSUMPTION',
            salePrice: 398,
            profit: 278,
          }),
          expect.objectContaining({
            productId: 'SYS_PACKAGE_PAID',
            salePrice: 398,
            profit: 398,
          }),
        ]),
      }),
      expect.objectContaining({
        totalRevenueOverride: 398,
        totalProfitOverride: 278,
      }),
    );
    expect(
      transactionClient.spaceSessionPackageItem.findMany,
    ).toHaveBeenCalled();
    expect(commissionCoreService.createSettledRecords).toHaveBeenCalledTimes(1);
    expect(commissionCoreService.createSettledRecords).toHaveBeenCalledWith(
      transactionClient,
      expect.objectContaining({
        assignments: [
          expect.objectContaining({
            technicianId: 8,
            serviceIds: [1],
            serviceQuantities: [1],
            commission: 1000,
          }),
          expect.objectContaining({
            technicianId: 9,
            serviceIds: [2],
            serviceQuantities: [2],
            commission: 1000,
          }),
        ],
      }),
    );
    // 追加点单库存流水 + 开台套餐出库流水统一回填销售单号
    expect(
      transactionClient.inventoryAdjustmentLog.updateMany,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ relatedSpaceSessionId: 9 }),
        data: { saleOrderId: 12 },
      }),
    );
    expect(careRecordWriterService.writeAfterSettlement).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 9,
        serviceName: '针灸、按摩',
        technicianName: '技师甲、技师乙',
        amountYuan: 398,
      }),
    );
  });

  it('套餐会话不允许自动结账：source=auto 直接拒绝且不建销售单', async () => {
    const user = createSpaceTestUser();
    const session = makePackageSession();
    const checkoutAt = createSpaceCheckoutAt();
    arrangePackageSettlement(session);
    const settlement = buildSpaceSessionSettlement({
      session,
      checkoutAt,
      payload: {},
      items: [],
      renewRecords: [],
    });

    await expect(
      service.settleSession(user, {
        session,
        checkoutAt,
        paymentMethod: 'cash',
        source: 'auto',
        settlement,
        renewRecords: [],
      }),
    ).rejects.toThrow('空间套餐会话不支持自动结账');
    expect(salesRecordService.create).not.toHaveBeenCalled();
  });

  it('套餐会话存在续费记录时拒绝结账（禁止旧续费抵扣）', async () => {
    const user = createSpaceTestUser();
    const session = makePackageSession();
    const checkoutAt = createSpaceCheckoutAt();
    arrangePackageSettlement(session);
    transactionClient.spaceSessionRenewRecord.findMany.mockResolvedValue([
      {
        id: 1,
        sessionId: 9,
        recordId: 'rn_1',
        amount: 3000,
        addedMinutes: 30,
        paymentMethod: 'cash',
        grouponCode: null,
        grouponPlatform: null,
        voucherFaceAmount: null,
        note: null,
        renewedAt: BigInt(0),
        createdAt: new Date(),
      },
    ]);
    const settlement = buildSpaceSessionSettlement({
      session,
      checkoutAt,
      payload: {},
      items: [],
      renewRecords: [],
    });

    await expect(
      service.settleSession(user, {
        session,
        checkoutAt,
        paymentMethod: 'cash',
        settlement,
        renewRecords: [],
      }),
    ).rejects.toThrow('空间套餐会话不支持续费抵扣');
    expect(salesRecordService.create).not.toHaveBeenCalled();
  });
});
