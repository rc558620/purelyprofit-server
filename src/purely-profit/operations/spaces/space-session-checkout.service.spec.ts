import { Test, TestingModule } from '@nestjs/testing';

import { CommerceAccessService } from '../../commerce/commerce-access.service';
import { PrismaService } from '../../../prisma/prisma.service';
import { CacheInvalidatorService } from '../../../redis/invalidator';
import { RedisService } from '../../../redis/redis.service';
import { SalesRecordService } from '../sales-record/sales-record.service';
import { SpaceSessionCheckoutLockService } from './space-session-checkout-lock.service';
import { SpaceSessionCheckoutService } from './space-session-checkout.service';
import { SpaceSessionSettlementService } from './space-session-settlement.service';
import { SpaceSessionSaleOrderService } from './space-session-sale-order.service';
import { SpaceCareRecordWriterService } from './space-care-record-writer.service';
import { SpaceReservationsStateService } from './space-reservations-state.service';
import { MarketingConsumptionLinkService } from '../../marketing/marketing-consumption-link.service';
import { CommissionCoreService } from '../commission/commission-core.service';
import { ScanOrderingRealtimeService } from '../../../purely-club/scan-ordering/scan-ordering-realtime.service';
import { SpacePrintDataService } from './space-print-data.service';
import { SpacePrintSettingsService } from './space-print-settings.service';
import {
  createSalesOrderResponse,
  createSpaceCheckoutAt,
  createSpaceSessionRecord,
  createSpaceTestUser,
  createSpaceTransactionClient,
  createUpdatedSpaceSession,
  expectedSalesRecordCreateOptions,
} from './space-session.spec-helpers';

describe('SpaceSessionCheckoutService', () => {
  let service: SpaceSessionCheckoutService;

  const transactionClient = createSpaceTransactionClient();
  const prismaService = {
    spaceSession: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
    },
    $transaction: jest.fn(),
  };
  const commerceAccessService = {
    ensureCanAccessStore: jest.fn(),
    canAccessStoreWithPermission: jest.fn().mockResolvedValue(true),
  };
  const checkoutLockService = {
    createLock: jest.fn(),
    requireValidLock: jest.fn(),
    deleteLock: jest.fn(),
  };
  const salesRecordService = {
    create: jest.fn(),
  };
  const cacheInvalidatorService = {
    invalidateSalesDerived: jest.fn(),
    invalidateSpacesReadCaches: jest.fn(),
  };
  const redisClient = {
    set: jest.fn(),
    eval: jest.fn(),
  };
  const redisService = {
    getClient: jest.fn(() => redisClient),
    getJson: jest.fn().mockResolvedValue(null),
    setJson: jest.fn().mockResolvedValue(undefined),
  };
  const commissionCoreService = {
    buildServicesMap: jest.fn(),
    resolveTechnicianNames: jest.fn(),
    normalizeAssignments: jest.fn(),
    recomputeAssignments: jest.fn(),
    createSettledRecords: jest.fn().mockResolvedValue(undefined),
    markSettledRecordsIncluded: jest.fn(),
    listConfigRecords: jest.fn(),
  };
  const marketingConsumptionLinkService = {
    linkSpaceSettlementConsumption: jest.fn().mockResolvedValue(undefined),
    invalidateMarketingDerived: jest.fn().mockResolvedValue(undefined),
  };
  const printDataService = {
    loadOrder: jest.fn().mockResolvedValue(null),
  };
  const printSettingsService = {
    getByStoreId: jest.fn(),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    // 默认浏览器通道：只有该通道会消费结账小票快照
    printSettingsService.getByStoreId.mockResolvedValue({
      spacePrintChannel: 'browser',
      spaceCloudPrinterSn: null,
      spaceUsbPrinter: null,
    });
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

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SpaceSessionCheckoutService,
        SpaceSessionSettlementService,
        { provide: PrismaService, useValue: prismaService },
        { provide: CommerceAccessService, useValue: commerceAccessService },
        {
          provide: SpaceSessionCheckoutLockService,
          useValue: checkoutLockService,
        },
        { provide: SalesRecordService, useValue: salesRecordService },
        {
          // 使用真实包装器，让断言落到内部 SalesRecordService.create 的 3 参数签名上
          provide: SpaceSessionSaleOrderService,
          useFactory: () =>
            new SpaceSessionSaleOrderService(salesRecordService as never),
        },
        {
          provide: CacheInvalidatorService,
          useValue: cacheInvalidatorService,
        },
        { provide: RedisService, useValue: redisService },
        {
          provide: SpaceReservationsStateService,
          useValue: {
            ensureReservationCanBeFulfilled: jest.fn(),
            findNextReservationToActivate: jest.fn().mockResolvedValue(null),
            cancelMatchedReservationAfterCheckout: jest
              .fn()
              .mockResolvedValue(null),
            resolveReservationBackStatus: jest.fn().mockResolvedValue('idle'),
          },
        },
        {
          provide: CommissionCoreService,
          useValue: commissionCoreService,
        },
        {
          provide: MarketingConsumptionLinkService,
          useValue: marketingConsumptionLinkService,
        },
        {
          provide: SpaceCareRecordWriterService,
          useValue: {
            writeAfterSettlement: jest
              .fn()
              .mockResolvedValue({ status: 'skipped', reason: 'no-phone' }),
          },
        },
        {
          // 结账完成实时广播：本文件只验证结账编排，广播由实时服务与结算服务各自覆盖
          provide: ScanOrderingRealtimeService,
          useValue: { publishSpaceSessionSettled: jest.fn() },
        },
        {
          // 结账响应追加的权威小票快照：默认读取失败，验证结账不受影响
          provide: SpacePrintDataService,
          useValue: printDataService,
        },
        {
          // 按门店通道决定是否构建快照：只有 browser 会消费
          provide: SpacePrintSettingsService,
          useValue: printSettingsService,
        },
      ],
    }).compile();

    service = module.get<SpaceSessionCheckoutService>(
      SpaceSessionCheckoutService,
    );
  });

  it('countdown 固定台位费预览应直接返回预付款后的金额', async () => {
    const user = createSpaceTestUser();
    const checkoutAt = createSpaceCheckoutAt();
    const baseSession = createSpaceSessionRecord();
    const session = {
      ...baseSession,
      billingMode: 'countdown' as const,
      hourlyRate: 77700, // DB 存储为分（777元）
      countdownMinutes: 60,
      autoCheckout: false,
      prepaidPaymentMethod: 'cash' as const,
      prepaidAmount: 99900, // DB 存储为分（999元）
    };

    prismaService.spaceSession.findFirst.mockResolvedValue(session);
    checkoutLockService.createLock.mockResolvedValue({
      lockId: 'lock_preview_1',
      expiresAt: checkoutAt + 5 * 60 * 1000,
    });

    jest.spyOn(Date, 'now').mockReturnValue(checkoutAt);

    const result = await service.previewSpaceSessionCheckout(user, 9, {
      timeFeeMode: 'unit_price',
      countdownFeeMode: 'fixed',
    });

    expect(result).toMatchObject({
      lockId: 'lock_preview_1',
      lockedAt: checkoutAt,
      expiresAt: checkoutAt + 5 * 60 * 1000,
      preview: {
        timeCost: 777, // 77700分 = 777元
        itemsCost: 20, // 2000分 = 20元
        renewDeduction: 0,
        prepaidDeduction: 999, // 99900分 = 999元
        totalAmount: -202, // 777 + 20 - 999 = -202元
        timeFeeMode: 'unit_price',
        countdownFeeMode: 'fixed',
      },
    });

    jest.restoreAllMocks();
  });

  it('timed 会话在按实际计时与按单价预览下都应扣减开台已收款', async () => {
    const user = createSpaceTestUser();
    const checkoutAt = createSpaceCheckoutAt();
    const baseSession = createSpaceSessionRecord();
    const session = {
      ...baseSession,
      startTime: new Date(2026, 5, 4, 9, 20, 0),
      billingMode: 'timed' as const,
      hourlyRate: 77700, // DB 存储为分（777元）
      sessionItems: [],
      itemsCost: 0, // DB 存储为分（0元）
      prepaidPaymentMethod: 'card' as const,
      prepaidAmount: 150000, // DB 存储为分（1500元）
    };

    prismaService.spaceSession.findFirst.mockResolvedValue(session);
    checkoutLockService.createLock
      .mockResolvedValueOnce({
        lockId: 'lock_preview_timed',
        expiresAt: checkoutAt + 5 * 60 * 1000,
      })
      .mockResolvedValueOnce({
        lockId: 'lock_preview_unit_price',
        expiresAt: checkoutAt + 5 * 60 * 1000,
      });

    jest.spyOn(Date, 'now').mockReturnValue(checkoutAt);

    const timedResult = await service.previewSpaceSessionCheckout(user, 9, {
      timeFeeMode: 'timed',
      countdownFeeMode: 'timed',
    });
    const unitPriceResult = await service.previewSpaceSessionCheckout(user, 9, {
      timeFeeMode: 'unit_price',
      countdownFeeMode: 'fixed',
    });

    expect(timedResult.preview).toMatchObject({
      durationMinutes: 70,
      timeCost: 906.5, // 70 × 777元 ÷ 60 = 906.50 元（整数分先乘后除，只向上取整一次）
      itemsCost: 0,
      prepaidDeduction: 1500, // 150000分 = 1500元
      totalAmount: -593.5, // 906.5 + 0 - 1500 = -593.5
      timeFeeMode: 'timed',
      countdownFeeMode: 'timed',
    });
    expect(unitPriceResult.preview).toMatchObject({
      durationMinutes: 70,
      timeCost: 777, // 77700分 = 777元
      itemsCost: 0,
      prepaidDeduction: 1500, // 150000分 = 1500元
      totalAmount: -723, // 777 + 0 - 1500 = -723元
      timeFeeMode: 'unit_price',
      countdownFeeMode: 'fixed',
    });

    jest.restoreAllMocks();
  });

  it('空间套餐结账预览：禁止按一口价结算，含时恰好到点不收空间费且展示套餐已付', async () => {
    const user = createSpaceTestUser();
    const baseSession = createSpaceSessionRecord();
    const startTime = new Date(2026, 5, 4, 9, 0, 0);
    const atExact = startTime.getTime() + 180 * 60 * 1000;
    const session = {
      ...baseSession,
      billingMode: 'mixed' as const,
      hourlyRate: 6000,
      startTime,
      sessionItems: [],
      itemsCost: 0,
      voucherOrderId: 501,
      packageSpacePolicy: 'included_minutes',
      packageIncludedMinutes: 180,
      packageHourlyRateFen: 6000,
      packagePaidAmountFen: 39800,
      packageCostFen: 12000,
      packageNameSnapshot: '欢聚套餐',
    };
    prismaService.spaceSession.findFirst.mockResolvedValue(session);
    checkoutLockService.createLock.mockResolvedValue({
      lockId: 'lock_pkg',
      expiresAt: atExact + 5 * 60 * 1000,
    });
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(atExact);

    await expect(
      service.previewSpaceSessionCheckout(user, 9, {
        timeFeeMode: 'unit_price',
        countdownFeeMode: 'fixed',
      }),
    ).rejects.toThrow('不允许按一口价结算');

    const result = await service.previewSpaceSessionCheckout(user, 9, {
      timeFeeMode: 'timed',
    });
    expect(result.preview).toMatchObject({
      timeCost: 0,
      itemsCost: 0,
      prepaidDeduction: 0,
      voucherConsumption: 0,
      packageConsumption: 398,
      totalAmount: 0,
    });
    nowSpy.mockRestore();
  });

  it('空间套餐结账：请求携带会员卡/团购券抵扣时直接拒绝', async () => {
    const user = createSpaceTestUser();
    const session = {
      ...createSpaceSessionRecord(),
      billingMode: 'items' as const,
      hourlyRate: null,
      voucherOrderId: 501,
      packageSpacePolicy: 'waived',
      packageIncludedMinutes: null,
      packageHourlyRateFen: null,
      packagePaidAmountFen: 39800,
      packageCostFen: 12000,
      packageNameSnapshot: '欢聚套餐',
    };
    prismaService.spaceSession.findFirst.mockResolvedValue(session);

    await expect(
      service.checkoutSpaceSession(user, 9, {
        paymentMethod: 'cash',
        lockId: 'lock_1',
        lockedAt: createSpaceCheckoutAt(),
        settlements: [
          {
            kind: 'member_card',
            target: 'time_fee',
            assetId: '8',
            amount: 10,
          },
        ],
      }),
    ).rejects.toThrow(
      '团购套餐券不支持与会员卡、团购券、手工预付或旧平台券叠加',
    );
    expect(checkoutLockService.requireValidLock).not.toHaveBeenCalled();
  });

  it('空间套餐零应收：旧端传 wechat 也归一为团购已付并清空现场渠道字段', async () => {
    const user = createSpaceTestUser();
    const checkoutAt = createSpaceCheckoutAt();
    const baseSession = createSpaceSessionRecord();
    const packageSession = {
      ...baseSession,
      startTime: new Date(checkoutAt - 30 * 60 * 1000),
      sessionItems: [],
      itemsCost: 0,
      voucherOrderId: 501,
      packageSpacePolicy: 'waived' as const,
      packageIncludedMinutes: null,
      packageHourlyRateFen: null,
      packagePaidAmountFen: 6240,
      packageCostFen: 0,
      packageNameSnapshot: '美容套餐1',
    };
    const updatedSession = createUpdatedSpaceSession();
    const createdOrder = createSalesOrderResponse();

    prismaService.spaceSession.findFirst.mockResolvedValue(packageSession);
    checkoutLockService.requireValidLock.mockResolvedValue({
      sessionId: 9,
      lockId: 'lock_1',
      lockedAt: checkoutAt,
      expiresAt: checkoutAt + 5 * 60 * 1000,
      sessionUpdatedAt: packageSession.updatedAt.getTime(),
    });
    salesRecordService.create.mockResolvedValue(createdOrder);
    transactionClient.$queryRaw.mockResolvedValue(undefined);
    transactionClient.spaceSession.findUnique.mockResolvedValue({
      status: 'active',
      updatedAt: packageSession.updatedAt,
      reservationId: packageSession.reservationId,
      guestName: packageSession.guestName,
      guestPhone: packageSession.guestPhone,
      startTime: packageSession.startTime,
      spaceId: packageSession.spaceId,
      customerId: null,
      activeCardId: null,
      voucherOrderId: packageSession.voucherOrderId,
      packageSpacePolicy: packageSession.packageSpacePolicy,
      packageIncludedMinutes: packageSession.packageIncludedMinutes,
      packageHourlyRateFen: packageSession.packageHourlyRateFen,
      packagePaidAmountFen: packageSession.packagePaidAmountFen,
      packageCostFen: packageSession.packageCostFen,
      packageNameSnapshot: packageSession.packageNameSnapshot,
      space: packageSession.space,
      sessionItems: [],
      sessionRenewRecords: [],
    });
    transactionClient.space.findUnique.mockResolvedValue({
      id: 7,
      enableDirtyRoom: true,
    });
    transactionClient.spaceSessionItem.findMany.mockResolvedValue([]);
    transactionClient.spaceSessionRenewRecord.findMany.mockResolvedValue([]);
    transactionClient.spaceSessionPackageItem.findMany.mockResolvedValue([]);
    transactionClient.spaceSession.update.mockResolvedValue(updatedSession);
    transactionClient.space.update.mockResolvedValue({ id: 7 });
    transactionClient.spaceReservation.findMany.mockResolvedValue([]);
    transactionClient.spaceReservation.findFirst.mockResolvedValue(null);

    await service.checkoutSpaceSession(user, 9, {
      paymentMethod: 'wechat',
      lockId: 'lock_1',
      lockedAt: checkoutAt,
      expectedPayable: 0,
    });

    expect(salesRecordService.create).toHaveBeenCalledWith(
      user,
      expect.objectContaining({ paymentMethod: 'groupon_voucher' }),
      expect.anything(),
    );
    const dto = salesRecordService.create.mock.calls[0][1] as Record<
      string,
      unknown
    >;
    expect(dto.customerPaymentMethod).toBeUndefined();
    expect(dto.grouponCode).toBeUndefined();
    expect(dto.grouponPlatform).toBeUndefined();
    expect(dto.voucherCode).toBeUndefined();
    expect(dto.voucherPlatform).toBeUndefined();
    expect(dto.voucherFaceAmount).toBeUndefined();
    expect(dto.settlementChannel).toBeUndefined();
  });

  it('空间套餐预览后并发新增消费：团购已付标记结账返回重新预览提示', async () => {
    const user = createSpaceTestUser();
    const checkoutAt = createSpaceCheckoutAt();
    const baseSession = createSpaceSessionRecord();
    const packageSession = {
      ...baseSession,
      voucherOrderId: 501,
      packageSpacePolicy: 'waived' as const,
      packageIncludedMinutes: null,
      packageHourlyRateFen: null,
      packagePaidAmountFen: 39800,
      packageCostFen: 0,
      packageNameSnapshot: '欢聚套餐',
    };

    prismaService.spaceSession.findFirst.mockResolvedValue(packageSession);
    checkoutLockService.requireValidLock.mockResolvedValue({
      sessionId: 9,
      lockId: 'lock_1',
      lockedAt: checkoutAt,
      expiresAt: checkoutAt + 5 * 60 * 1000,
      sessionUpdatedAt: packageSession.updatedAt.getTime(),
    });

    await expect(
      service.checkoutSpaceSession(user, 9, {
        paymentMethod: 'groupon_voucher',
        lockId: 'lock_1',
        lockedAt: checkoutAt,
        expectedPayable: 0,
      }),
    ).rejects.toThrow('请重新预览后再结账');
    expect(salesRecordService.create).not.toHaveBeenCalled();
  });

  it('checkout 应串起 settlement 并透传当前班次归属到销售记录创建', async () => {
    const user = createSpaceTestUser();
    const checkoutAt = createSpaceCheckoutAt();
    const session = createSpaceSessionRecord();
    const createdOrder = createSalesOrderResponse();
    const updatedSession = createUpdatedSpaceSession();

    prismaService.spaceSession.findFirst.mockResolvedValue(session);
    checkoutLockService.requireValidLock.mockResolvedValue({
      sessionId: 9,
      lockId: 'lock_1',
      lockedAt: checkoutAt,
      expiresAt: checkoutAt + 5 * 60 * 1000,
      sessionUpdatedAt: session.updatedAt.getTime(),
    });
    salesRecordService.create.mockResolvedValue(createdOrder);
    // 结账响应追加权威小票快照（浏览器打印直接用它，不再拼页面预览）
    printDataService.loadOrder.mockResolvedValue({
      orderNo: 'SO-12',
      storeName: '测试门店',
    });
    transactionClient.$queryRaw.mockResolvedValue(undefined);
    transactionClient.spaceSession.findUnique.mockResolvedValue({
      status: 'active',
      updatedAt: session.updatedAt,
      reservationId: session.reservationId,
      guestName: session.guestName,
      guestPhone: session.guestPhone,
      startTime: session.startTime,
      spaceId: session.spaceId,
    });
    transactionClient.space.findUnique.mockResolvedValue({
      id: 7,
      enableDirtyRoom: true,
    });
    // BUG-1 fix: 事务内重读 sessionItems
    transactionClient.spaceSessionItem.findMany.mockResolvedValue(
      session.sessionItems,
    );
    transactionClient.spaceSessionRenewRecord.findMany.mockResolvedValue([]);
    transactionClient.spaceSession.update.mockResolvedValue(updatedSession);
    transactionClient.space.update.mockResolvedValue({
      id: 7,
      // status 字段已移除
    });
    transactionClient.spaceReservation.findMany.mockResolvedValue([]);
    transactionClient.spaceReservation.findFirst.mockResolvedValue(null);

    const result = await service.checkoutSpaceSession(user, 9, {
      paymentMethod: 'cash',
      lockId: 'lock_1',
      lockedAt: checkoutAt,
    });

    expect(commerceAccessService.ensureCanAccessStore).toHaveBeenCalledWith(
      user,
      18,
      'operation-entry:create',
      '无权在该门店空间结账',
    );
    expect(salesRecordService.create).toHaveBeenCalledWith(
      user,
      expect.objectContaining({
        storeId: 18,
        items: [
          {
            productId: '201',
            productName: '可乐',
            categoryName: '饮品',
            salePrice: 20,
            profit: 8,
            quantity: 1,
          },
        ],
        paymentMethod: 'cash',
        date: checkoutAt,
      }),
      expect.objectContaining({
        ...expectedSalesRecordCreateOptions,
        totalRevenueOverride: 20,
        totalProfitOverride: 8,
        transactionClient,
      }),
    );
    expect(cacheInvalidatorService.invalidateSalesDerived).toHaveBeenCalledWith(
      18,
    );
    expect(checkoutLockService.deleteLock).toHaveBeenCalledWith('lock_1');
    expect(printDataService.loadOrder).toHaveBeenCalledWith(
      18,
      Number(createdOrder.id),
    );
    expect(result).toMatchObject({
      session: {
        id: '9',
        orderId: '12',
        status: 'settled',
      },
      spaceStatus: 'idle',
      salesOrder: createdOrder,
      // 结账打印与销售记录补打共用同一份快照
      receiptSnapshot: { orderNo: 'SO-12', storeName: '测试门店' },
    });
  });

  it('云打印通道结账不构建小票快照，避免关键路径多查整张订单', async () => {
    const user = createSpaceTestUser();
    const checkoutAt = createSpaceCheckoutAt();
    const session = createSpaceSessionRecord();
    const createdOrder = createSalesOrderResponse();
    const updatedSession = createUpdatedSpaceSession();
    printSettingsService.getByStoreId.mockResolvedValue({
      spacePrintChannel: 'cloud',
      spaceCloudPrinterSn: 'sn-1',
      spaceUsbPrinter: null,
    });

    prismaService.spaceSession.findFirst.mockResolvedValue(session);
    checkoutLockService.requireValidLock.mockResolvedValue({
      sessionId: 9,
      lockId: 'lock_1',
      lockedAt: checkoutAt,
      expiresAt: checkoutAt + 5 * 60 * 1000,
      sessionUpdatedAt: session.updatedAt.getTime(),
    });
    salesRecordService.create.mockResolvedValue(createdOrder);
    transactionClient.$queryRaw.mockResolvedValue(undefined);
    transactionClient.spaceSession.findUnique.mockResolvedValue({
      status: 'active',
      updatedAt: session.updatedAt,
      reservationId: session.reservationId,
      guestName: session.guestName,
      guestPhone: session.guestPhone,
      startTime: session.startTime,
      spaceId: session.spaceId,
    });
    transactionClient.space.findUnique.mockResolvedValue({
      id: 7,
      enableDirtyRoom: true,
    });
    transactionClient.spaceSessionItem.findMany.mockResolvedValue(
      session.sessionItems,
    );
    transactionClient.spaceSessionRenewRecord.findMany.mockResolvedValue([]);
    transactionClient.spaceSession.update.mockResolvedValue(updatedSession);
    transactionClient.space.update.mockResolvedValue({ id: 7 });
    transactionClient.spaceReservation.findMany.mockResolvedValue([]);
    transactionClient.spaceReservation.findFirst.mockResolvedValue(null);

    const result = await service.checkoutSpaceSession(user, 9, {
      paymentMethod: 'cash',
      lockId: 'lock_1',
      lockedAt: checkoutAt,
    });

    expect(printDataService.loadOrder).not.toHaveBeenCalled();
    expect(result).not.toHaveProperty('receiptSnapshot');
  });

  it('结账后清锁失败不应把已完成的结账打成接口失败', async () => {
    const user = createSpaceTestUser();
    const checkoutAt = createSpaceCheckoutAt();
    const session = createSpaceSessionRecord();
    const createdOrder = createSalesOrderResponse();
    const updatedSession = createUpdatedSpaceSession();

    prismaService.spaceSession.findFirst.mockResolvedValue(session);
    checkoutLockService.requireValidLock.mockResolvedValue({
      sessionId: 9,
      lockId: 'lock_1',
      lockedAt: checkoutAt,
      expiresAt: checkoutAt + 5 * 60 * 1000,
      sessionUpdatedAt: session.updatedAt.getTime(),
    });
    // 故障注入：主事务已提交后清锁失败（Redis 抖动）
    checkoutLockService.deleteLock.mockRejectedValueOnce(
      new Error('redis down'),
    );
    salesRecordService.create.mockResolvedValue(createdOrder);
    transactionClient.$queryRaw.mockResolvedValue(undefined);
    transactionClient.spaceSession.findUnique.mockResolvedValue({
      status: 'active',
      updatedAt: session.updatedAt,
      reservationId: session.reservationId,
      guestName: session.guestName,
      guestPhone: session.guestPhone,
      startTime: session.startTime,
      spaceId: session.spaceId,
    });
    transactionClient.space.findUnique.mockResolvedValue({
      id: 7,
      enableDirtyRoom: true,
    });
    transactionClient.spaceSessionItem.findMany.mockResolvedValue(
      session.sessionItems,
    );
    transactionClient.spaceSessionRenewRecord.findMany.mockResolvedValue([]);
    transactionClient.spaceSession.update.mockResolvedValue(updatedSession);
    transactionClient.space.update.mockResolvedValue({ id: 7 });
    transactionClient.spaceReservation.findMany.mockResolvedValue([]);
    transactionClient.spaceReservation.findFirst.mockResolvedValue(null);

    const result = await service.checkoutSpaceSession(user, 9, {
      paymentMethod: 'cash',
      lockId: 'lock_1',
      lockedAt: checkoutAt,
    });

    // 销售单与会话已落库：清锁失败只能告警，接口必须返回成功
    expect(result.session.status).toBe('settled');
    expect(result.salesOrder).toEqual(createdOrder);
    expect(checkoutLockService.deleteLock).toHaveBeenCalledWith('lock_1');
  });

  it('手动结账倒计时在按实际计时时也应抵扣开台预付款', async () => {
    const user = createSpaceTestUser();
    const checkoutAt = createSpaceCheckoutAt();
    const baseSession = createSpaceSessionRecord();
    const baseUpdatedSession = createUpdatedSpaceSession();
    const session = {
      ...baseSession,
      billingMode: 'countdown' as const,
      hourlyRate: 6000, // DB 存储为分（60元）
      countdownMinutes: 60,
      autoCheckout: false,
      prepaidPaymentMethod: 'cash' as const,
      prepaidAmount: 3000, // DB 存储为分（30元）
      space: {
        ...baseSession.space,
        enableDirtyRoom: true,
      },
    };
    const updatedSession = {
      ...baseUpdatedSession,
      billingMode: 'countdown' as const,
      hourlyRate: 6000, // DB 存储为分（60元）
      countdownMinutes: 60,
      autoCheckout: false,
      prepaidPaymentMethod: 'cash' as const,
      prepaidAmount: 3000, // DB 存储为分（30元）
      space: {
        ...baseUpdatedSession.space,
        enableDirtyRoom: true,
      },
    };
    const createdOrder = createSalesOrderResponse();

    prismaService.spaceSession.findFirst.mockResolvedValue(session);
    checkoutLockService.requireValidLock.mockResolvedValue({
      sessionId: 9,
      lockId: 'lock_2',
      lockedAt: checkoutAt,
      expiresAt: checkoutAt + 5 * 60 * 1000,
      sessionUpdatedAt: session.updatedAt.getTime(),
      timeFeeMode: 'timed',
      countdownFeeMode: 'timed',
    });
    salesRecordService.create.mockResolvedValue(createdOrder);
    transactionClient.$queryRaw.mockResolvedValue(undefined);
    transactionClient.spaceSession.findUnique.mockResolvedValue({
      status: 'active',
      updatedAt: session.updatedAt,
      reservationId: session.reservationId,
      guestName: session.guestName,
      guestPhone: session.guestPhone,
      startTime: session.startTime,
      spaceId: session.spaceId,
    });
    transactionClient.space.findUnique.mockResolvedValue({
      id: 7,
      enableDirtyRoom: true,
    });
    // BUG-1 fix: 事务内重读 sessionItems
    transactionClient.spaceSessionItem.findMany.mockResolvedValue(
      session.sessionItems,
    );
    transactionClient.spaceSessionRenewRecord.findMany.mockResolvedValue([]);
    transactionClient.spaceSession.update.mockResolvedValue(updatedSession);
    transactionClient.space.update.mockResolvedValue({
      id: 7,
      // status 字段已移除
    });
    transactionClient.spaceReservation.findMany.mockResolvedValue([]);
    transactionClient.spaceReservation.findFirst.mockResolvedValue(null);

    await service.checkoutSpaceSession(user, 9, {
      paymentMethod: 'cash',
      lockId: 'lock_2',
      lockedAt: checkoutAt,
      timeFeeMode: 'timed',
      countdownFeeMode: 'timed',
    });

    expect(salesRecordService.create).toHaveBeenCalledWith(
      user,
      expect.objectContaining({
        items: expect.arrayContaining([
          expect.objectContaining({
            productId: 'SYS_PREPAID_DEDUCTION',
            productName: '预付款',
            salePrice: 30,
            profit: 30,
            quantity: 1,
          }),
        ]),
      }),
      expect.objectContaining({
        ...expectedSalesRecordCreateOptions,
        totalRevenueOverride: 80,
        totalProfitOverride: 68,
        transactionClient,
      }),
    );
  });
});
