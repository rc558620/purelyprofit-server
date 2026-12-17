import { ConflictException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../../prisma/prisma.service';
import { CacheInvalidatorService } from '../../../redis/invalidator';
import { CommerceAccessService } from '../../commerce/commerce-access.service';
import { ScanOrderingRealtimeService } from '../../../purely-club/scan-ordering/scan-ordering-realtime.service';
import { ScanOrderingRefundService } from '../../../purely-club/scan-ordering/scan-ordering-refund.service';
import { ScanOrderingUnpaidOrderClosureService } from '../../../purely-club/scan-ordering/scan-ordering-unpaid-order-closure.service';
import { SalesRecordRefundService } from '../sales-record/sales-record-refund.service';
import { ScanOrderingOrderRefundBalanceService } from './scan-ordering-order-refund-balance.service';
import { ScanOrderingRefundStockRestoreService } from './scan-ordering-refund-stock-restore.service';
import { ScanOrderingOrderRefundHandlingService } from './scan-ordering-order-refund.service';
import { ScanOrderingOrderRejectService } from './scan-ordering-order-reject.service';
import { ScanOrderingOrderRefundWechatService } from './scan-ordering-order-refund-wechat.service';
import { ScanOrderingOrderRefundWechatChannelService } from './scan-ordering-order-refund-wechat-channel.service';
import { ScanOrderingOrderRefundWechatSettlementService } from './scan-ordering-order-refund-wechat-settlement.service';
import { ScanOrderingOrderRefundWechatRetryService } from './scan-ordering-order-refund-wechat-retry.service';
import { ScanOrderingRefundTransitionService } from './scan-ordering-refund-transition.service';
import { ScanOrderingRefundRealtimeService } from './scan-ordering-refund-realtime.service';
import { ScanOrderingVoucherRevocationService } from './scan-ordering-voucher-revocation.service';
import { ClubWechatRefundService } from '../../../purely-club/payments/club-wechat-refund.service';
import { AlertService } from '../../../shared/alert/alert.service';

describe('ScanOrderingOrderRefundHandlingService.completeRefund', () => {
  let service: ScanOrderingOrderRefundHandlingService;
  let refundRealtimeService: ScanOrderingRefundRealtimeService;
  let refundWechatFlowService: ScanOrderingOrderRefundWechatService;

  const prismaService = {
    $transaction: jest.fn(),
    scanOrders: {
      findFirst: jest.fn(),
      updateMany: jest.fn(),
      findUnique: jest.fn(),
      findUniqueOrThrow: jest.fn(),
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
    scanOrderPaymentAttempt: {
      updateMany: jest.fn(),
    },
    scanOrderCouponUsage: {
      updateMany: jest.fn(),
    },
    scanOrderStatusHistory: {
      create: jest.fn(),
    },
    scanOrderRefundTask: {
      updateMany: jest.fn(),
      findMany: jest.fn(),
      findFirst: jest.fn(),
    },
    saleOrder: {
      findUnique: jest.fn(),
    },
  };

  const commerceAccessService = {
    resolveSingleStoreId: jest.fn(),
  };

  const realtimeService = {
    publishOrderStatusChanged: jest.fn(),
  };

  const refundService = {
    markRefundTaskFailed: jest.fn().mockResolvedValue(undefined),
    markRefundTaskSucceededInTransaction: jest.fn(),
    createRefundTask: jest.fn(),
    createRefundTaskInTransaction: jest.fn(),
    // 微信退款受理未终态（PROCESSING）时的任务状态流转
    markRefundTaskProcessing: jest.fn().mockResolvedValue(undefined),
    markRefundTaskFailedPermanently: jest.fn().mockResolvedValue(undefined),
    markRefundTaskRetryable: jest.fn().mockResolvedValue(undefined),
  };

  const balanceRefundService = {
    refund: jest.fn(),
  };

  const salesRecordRefundService = {
    refundInTransaction: jest.fn(),
  };

  const stockRestoreService = {
    restoreReservedStock: jest.fn(),
    refundSaleOrder: jest.fn(),
  };

  const configService = {
    get: jest.fn(),
  };

  const cacheInvalidatorService = {
    invalidateSalesDerived: jest.fn(),
  };

  const wechatRefundService = {
    requestRefund: jest.fn(),
    queryRefund: jest.fn(),
  };

  const unpaidOrderClosureService = {
    close: jest.fn(),
  };

  const alertService = { send: jest.fn().mockResolvedValue(undefined) };

  beforeEach(async () => {
    jest.clearAllMocks();
    prismaService.$transaction.mockImplementation(
      async (callback: (tx: typeof prismaService) => Promise<unknown>) =>
        callback(prismaService),
    );
    commerceAccessService.resolveSingleStoreId.mockResolvedValue(11);
    realtimeService.publishOrderStatusChanged.mockResolvedValue(undefined);
    refundService.markRefundTaskSucceededInTransaction.mockResolvedValue(
      undefined,
    );
    salesRecordRefundService.refundInTransaction.mockResolvedValue(undefined);
    stockRestoreService.restoreReservedStock.mockResolvedValue(undefined);
    stockRestoreService.refundSaleOrder.mockResolvedValue(undefined);
    prismaService.scanOrderStatusHistory.create.mockResolvedValue({});
    prismaService.scanOrderPaymentAttempt.updateMany.mockResolvedValue({
      count: 1,
    });
    prismaService.scanOrderCouponUsage.updateMany.mockResolvedValue({
      count: 0,
    });
    prismaService.scanOrderItem.findMany.mockResolvedValue([]);
    prismaService.scanOrders.findUniqueOrThrow.mockResolvedValue({
      id: 1001,
      storeId: 11,
    });
    prismaService.scanOrders.findUnique.mockResolvedValue({
      id: 1001,
      storeId: 11,
      sessionId: 55,
      status: 'rejected',
      paymentStatus: 'refunded',
      fulfillmentStatus: 'closed',
      refundTasks: [],
    });
    configService.get.mockReturnValue('development');
    cacheInvalidatorService.invalidateSalesDerived.mockResolvedValue(undefined);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ScanOrderingOrderRefundHandlingService,
        ScanOrderingOrderRejectService,
        ScanOrderingOrderRefundWechatService,
        ScanOrderingOrderRefundWechatChannelService,
        ScanOrderingOrderRefundWechatSettlementService,
        ScanOrderingOrderRefundWechatRetryService,
        ScanOrderingRefundTransitionService,
        ScanOrderingRefundRealtimeService,
        { provide: PrismaService, useValue: prismaService },
        { provide: CommerceAccessService, useValue: commerceAccessService },
        { provide: ScanOrderingRealtimeService, useValue: realtimeService },
        { provide: ScanOrderingRefundService, useValue: refundService },
        {
          provide: ScanOrderingOrderRefundBalanceService,
          useValue: balanceRefundService,
        },
        {
          provide: SalesRecordRefundService,
          useValue: salesRecordRefundService,
        },
        {
          provide: ScanOrderingRefundStockRestoreService,
          useValue: stockRestoreService,
        },
        { provide: ConfigService, useValue: configService },
        { provide: ClubWechatRefundService, useValue: wechatRefundService },
        {
          provide: CacheInvalidatorService,
          useValue: cacheInvalidatorService,
        },
        {
          provide: ScanOrderingUnpaidOrderClosureService,
          useValue: unpaidOrderClosureService,
        },
        {
          provide: ScanOrderingVoucherRevocationService,
          useValue: {
            findBoundVoucher: jest.fn().mockResolvedValue(null),
            isExpired: jest.fn().mockReturnValue(false),
            resolveOperator: jest.fn().mockResolvedValue(null),
            revokeInTransaction: jest.fn(),
            applyPostCommit: jest.fn().mockResolvedValue(undefined),
          },
        },
        { provide: AlertService, useValue: alertService },
      ],
    }).compile();

    service = module.get<ScanOrderingOrderRefundHandlingService>(
      ScanOrderingOrderRefundHandlingService,
    );
    refundRealtimeService = module.get<ScanOrderingRefundRealtimeService>(
      ScanOrderingRefundRealtimeService,
    );
    refundWechatFlowService = module.get<ScanOrderingOrderRefundWechatService>(
      ScanOrderingOrderRefundWechatService,
    );
  });

  it('普通退款完成确认：订单置为 rejected/refunded/closed 并版本加一', async () => {
    prismaService.scanOrders.updateMany.mockResolvedValueOnce({ count: 1 });

    await service.completeRefund({ id: 1, name: '收银员' } as never, 1001, 2, {
      refundNo: 'RF20260803001',
      refundId: 'wx-refund-123',
    });

    expect(prismaService.scanOrders.updateMany).toHaveBeenCalledWith({
      where: {
        id: 1001,
        storeId: 11,
        version: 2,
        status: 'refunding',
        paymentStatus: 'refunding',
      },
      data: {
        status: 'rejected',
        paymentStatus: 'refunded',
        fulfillmentStatus: 'closed',
        version: { increment: 1 },
      },
    });
  });

  it('普通退款完成确认：委托库存恢复与销售冲销服务各一次', async () => {
    prismaService.scanOrders.updateMany.mockResolvedValueOnce({ count: 1 });

    await service.completeRefund({ id: 1, name: '收银员' } as never, 1001, 2);

    expect(stockRestoreService.restoreReservedStock).toHaveBeenCalledTimes(1);
    expect(stockRestoreService.refundSaleOrder).toHaveBeenCalledTimes(1);
  });

  it('普通退款完成确认：只创建一次标准销售退款与财务退款', async () => {
    prismaService.scanOrders.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaService.saleOrder.findUnique.mockResolvedValue({ id: 500 });

    await service.completeRefund({ id: 1, name: '收银员' } as never, 1001, 2);

    expect(stockRestoreService.refundSaleOrder).toHaveBeenCalledTimes(1);
  });

  it('普通退款完成确认：无标准销售单时仍委托销售冲销服务（内部跳过）', async () => {
    prismaService.scanOrders.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaService.saleOrder.findUnique.mockResolvedValue(null);

    await service.completeRefund({ id: 1, name: '收银员' } as never, 1001, 2);

    expect(stockRestoreService.refundSaleOrder).toHaveBeenCalledTimes(1);
  });

  it('普通退款完成确认：已 refunded 的订单重复确认抛 ConflictException 且不恢复库存', async () => {
    prismaService.scanOrders.updateMany.mockResolvedValueOnce({ count: 0 });
    prismaService.scanOrders.findFirst.mockResolvedValue({
      id: 1001,
      status: 'rejected',
      paymentStatus: 'refunded',
    });

    await expect(
      service.completeRefund({ id: 1, name: '收银员' } as never, 1001, 3),
    ).rejects.toBeInstanceOf(ConflictException);

    expect(prismaService.scanOrderItem.findMany).not.toHaveBeenCalled();
    expect(stockRestoreService.restoreReservedStock).not.toHaveBeenCalled();
    expect(stockRestoreService.refundSaleOrder).not.toHaveBeenCalled();
  });

  it('普通退款完成确认：推送事件必须携带最新乐观锁版本（否则商家端后续操作 409）', async () => {
    prismaService.scanOrders.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaService.scanOrders.findUnique.mockResolvedValue({
      id: 1001,
      storeId: 11,
      sessionId: 55,
      version: 3,
      status: 'rejected',
      paymentStatus: 'refunded',
      fulfillmentStatus: 'closed',
      pickupNumber: 5,
      refundTasks: [],
    });

    await service.completeRefund({ id: 1, name: '收银员' } as never, 1001, 2);

    expect(realtimeService.publishOrderStatusChanged).toHaveBeenCalledWith(
      expect.objectContaining({
        orderId: 1001,
        version: 3,
        status: 'rejected',
        paymentStatus: 'refunded',
      }),
    );
  });

  it('拒单置退款中：状态变更事件必须携带新版本，商家端「确认退款完成」才不会 409', async () => {
    prismaService.scanOrders.findUnique.mockResolvedValue({
      id: 1001,
      storeId: 11,
      sessionId: 55,
      version: 2,
      status: 'refunding',
      paymentStatus: 'refunding',
      fulfillmentStatus: 'preparing',
    });

    await refundRealtimeService.publishOrderStatusAfterChange(1001);

    expect(realtimeService.publishOrderStatusChanged).toHaveBeenCalledWith(
      expect.objectContaining({
        orderId: 1001,
        version: 2,
        status: 'refunding',
        paymentStatus: 'refunding',
      }),
    );
  });

  // ─── autoRefundByTimeout：系统超时自动退款 ───────────────────

  it('系统超时退款：手工补录单直接跳过，不发起任何退款', async () => {
    prismaService.scanOrders.findFirst.mockResolvedValue({
      id: 1001,
      storeId: 11,
      paymentStatus: 'paid',
      paidAmount: 2500,
      manualEntry: true,
      paymentAttempts: [],
    });

    await service.autoRefundByTimeout({
      orderId: 1001,
      storeId: 11,
      version: 2,
      fromStatus: 'pending_acceptance',
      reason: '商家超时未接单，系统自动退款',
    });

    expect(prismaService.scanOrders.updateMany).not.toHaveBeenCalled();
    expect(balanceRefundService.refund).not.toHaveBeenCalled();
    expect(refundService.createRefundTask).not.toHaveBeenCalled();
    expect(wechatRefundService.requestRefund).not.toHaveBeenCalled();
  });

  it('系统超时退款：未支付订单直接置拒绝并释放预留库存', async () => {
    prismaService.scanOrders.findFirst.mockResolvedValue({
      id: 1001,
      storeId: 11,
      paymentStatus: 'unpaid',
      paidAmount: 0,
      manualEntry: false,
      paymentAttempts: [],
    });
    prismaService.scanOrders.updateMany.mockResolvedValue({ count: 1 });

    await service.autoRefundByTimeout({
      orderId: 1001,
      storeId: 11,
      version: 2,
      fromStatus: 'pending_acceptance',
      reason: '商家超时未接单，系统自动退款',
    });

    expect(prismaService.scanOrders.updateMany).toHaveBeenCalledWith({
      where: {
        id: 1001,
        storeId: 11,
        version: 2,
        status: 'pending_acceptance',
      },
      data: {
        status: 'rejected',
        fulfillmentStatus: 'closed',
        version: { increment: 1 },
        rejectReason: '商家超时未接单，系统自动退款',
      },
    });
    expect(stockRestoreService.restoreReservedStock).toHaveBeenCalledTimes(1);
  });

  it('系统超时退款：余额支付原路退回余额并推送完成事件', async () => {
    prismaService.scanOrders.findFirst.mockResolvedValue({
      id: 1001,
      storeId: 11,
      paymentStatus: 'paid',
      paidAmount: 2500,
      manualEntry: false,
      paymentAttempts: [
        {
          id: 801,
          paymentChannel: 'marketing_balance',
          merchantPaymentNo: null,
          providerTransactionId: null,
        },
      ],
    });
    balanceRefundService.refund.mockResolvedValue({
      id: 1001,
      storeId: 11,
      sessionId: 55,
      status: 'rejected',
      paymentStatus: 'refunded',
      fulfillmentStatus: 'closed',
      pickupNumber: 5,
      refundTasks: [],
    });

    await service.autoRefundByTimeout({
      orderId: 1001,
      storeId: 11,
      version: 2,
      fromStatus: 'pending_acceptance',
      reason: '商家超时未接单，系统自动退款',
    });

    expect(balanceRefundService.refund).toHaveBeenCalledWith(
      {
        orderId: 1001,
        storeId: 11,
        version: 2,
        reason: '商家超时未接单，系统自动退款',
        fromStatus: 'pending_acceptance',
      },
      expect.objectContaining({ id: 0 }),
      'system',
    );
    expect(realtimeService.publishOrderStatusChanged).toHaveBeenCalled();
  });

  it('系统超时退款：制作中微信订单自动调微信退款 API 并完成闭环', async () => {
    prismaService.scanOrders.findFirst.mockResolvedValue({
      id: 1001,
      storeId: 11,
      paymentStatus: 'paid',
      paidAmount: 2500,
      manualEntry: false,
      paymentAttempts: [
        {
          id: 801,
          paymentChannel: 'wechat_jsapi',
          merchantPaymentNo: 'SO123-WX1A2B',
          providerTransactionId: 'txn-123',
        },
      ],
    });
    prismaService.scanOrders.updateMany.mockResolvedValue({ count: 1 });
    refundService.createRefundTask.mockResolvedValue('SR20260819001');
    wechatRefundService.requestRefund.mockResolvedValue({
      refundId: 'wx-refund-001',
      status: 'SUCCESS',
    });

    await service.autoRefundByTimeout({
      orderId: 1001,
      storeId: 11,
      version: 2,
      fromStatus: 'preparing',
      reason: '商家超时未出餐，系统自动退款',
    });

    // 置退款中的乐观锁条件必须匹配 preparing 源状态
    expect(prismaService.scanOrders.updateMany).toHaveBeenNthCalledWith(1, {
      where: {
        id: 1001,
        storeId: 11,
        version: 2,
        status: 'preparing',
      },
      data: {
        status: 'refunding',
        paymentStatus: 'refunding',
        rejectReason: '商家超时未出餐，系统自动退款',
        version: { increment: 1 },
      },
    });
    // 退款任务标记为系统超时触发
    expect(refundService.createRefundTask).toHaveBeenCalledWith(
      expect.objectContaining({
        triggerType: 'system_timeout',
        operatorType: 'system',
        merchantPaymentNo: 'SO123-WX1A2B',
        refundAmount: 2500,
      }),
    );
    // 微信退款 API：out_trade_no 传商户支付单号
    expect(wechatRefundService.requestRefund).toHaveBeenCalledWith({
      storeId: 11,
      orderNo: 'SO123-WX1A2B',
      refundNo: 'SR20260819001',
      totalFen: 2500,
      refundFen: 2500,
      reason: '商家超时未出餐，系统自动退款',
    });
    // 闭环：库存恢复 + 销售冲销 + 退款任务标记成功 + 实时推送
    expect(stockRestoreService.restoreReservedStock).toHaveBeenCalledTimes(1);
    expect(
      refundService.markRefundTaskSucceededInTransaction,
    ).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        providerRefundId: 'wx-refund-001',
      }),
    );
    expect(realtimeService.publishOrderStatusChanged).toHaveBeenCalled();
  });

  it('商家拒单自动退款：建商家触发任务、调微信退款并一次调用内闭环为已退款', async () => {
    prismaService.scanOrders.updateMany.mockResolvedValue({ count: 1 });
    refundService.createRefundTask.mockResolvedValue('SR20260819003');
    wechatRefundService.requestRefund.mockResolvedValue({
      refundId: 'wx-refund-003',
      status: 'SUCCESS',
    });

    await refundWechatFlowService.initiateMerchantRejectRefund({
      user: { id: 201 } as never,
      orderId: 1001,
      storeId: 11,
      version: 1,
      reason: '商家拒单',
      paidAmount: 2500,
      paymentAttempt: {
        id: 801,
        merchantPaymentNo: 'SO123-WX1A2B',
        providerTransactionId: 'txn-123',
      },
    });

    // 退款任务归属商家拒单，操作员为执行拒单的商家账号
    expect(refundService.createRefundTask).toHaveBeenCalledWith(
      expect.objectContaining({
        triggerType: 'merchant_reject',
        operatorType: 'merchant',
        operatorId: 201,
        refundAmount: 2500,
        merchantPaymentNo: 'SO123-WX1A2B',
      }),
    );
    // 立即调用微信退款 API（不再等商家二次确认）
    expect(wechatRefundService.requestRefund).toHaveBeenCalledWith(
      expect.objectContaining({
        storeId: 11,
        orderNo: 'SO123-WX1A2B',
        refundNo: 'SR20260819003',
        totalFen: 2500,
        refundFen: 2500,
      }),
    );
    // 同一次调用内闭环：退款中 → 已退款/已拒绝
    expect(prismaService.scanOrders.updateMany).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: expect.objectContaining({
          // 置退款中已把版本推进到 2，闭环必须用新版本，否则命中 0 行卡在退款中
          version: 2,
          status: 'refunding',
          paymentStatus: 'refunding',
        }),
        data: expect.objectContaining({
          status: 'rejected',
          paymentStatus: 'refunded',
        }),
      }),
    );
    expect(realtimeService.publishOrderStatusChanged).toHaveBeenCalled();
  });

  it('微信退款返回 PROCESSING：订单保持退款中，不提前落已退款', async () => {
    prismaService.scanOrders.updateMany.mockResolvedValue({ count: 1 });
    refundService.createRefundTask.mockResolvedValue('SR20260819004');
    wechatRefundService.requestRefund.mockResolvedValue({
      refundId: 'wx-refund-004',
      status: 'PROCESSING',
    });
    // 短轮询补查仍是 PROCESSING：确认不会被误判成已退款
    wechatRefundService.queryRefund.mockResolvedValue({
      refundId: 'wx-refund-004',
      status: 'PROCESSING',
    });

    // 假定时器：补查退避是真实 setTimeout，不能真等 3 秒
    jest.useFakeTimers();
    try {
      const pending = refundWechatFlowService.initiateMerchantRejectRefund({
        user: { id: 201 } as never,
        orderId: 1001,
        storeId: 11,
        version: 1,
        reason: '商家拒单',
        paidAmount: 2500,
        paymentAttempt: {
          id: 801,
          merchantPaymentNo: 'SO123-WX1A2B',
          providerTransactionId: 'txn-123',
        },
      });
      await jest.advanceTimersByTimeAsync(3_500);
      await pending;
    } finally {
      jest.useRealTimers();
    }

    // 受理 ≠ 已退款：任务转「等待渠道终态」，订单仍停在退款中
    expect(refundService.markRefundTaskProcessing).toHaveBeenCalledWith(
      1001,
      'SR20260819004',
      expect.stringContaining('PROCESSING'),
    );
    expect(
      refundService.markRefundTaskSucceededInTransaction,
    ).not.toHaveBeenCalled();
    // 只有置退款中那一次更新（没有第二次闭环更新）
    expect(prismaService.scanOrders.updateMany).toHaveBeenCalledTimes(1);
    // 置退款中必须广播：顾客端/商家端靠它把卡片切到「退款中」
    expect(realtimeService.publishOrderStatusChanged).toHaveBeenCalled();
  });

  it('微信先回 PROCESSING、补查拿到 SUCCESS：当次请求内直接闭环为已退款', async () => {
    prismaService.scanOrders.updateMany.mockResolvedValue({ count: 1 });
    refundService.createRefundTask.mockResolvedValue('SR20260819005');
    wechatRefundService.requestRefund.mockResolvedValue({
      refundId: 'wx-refund-005',
      status: 'PROCESSING',
    });
    // 团购券同款做法：受理后最多补查 3 次，拿到终态就不再让商家等
    wechatRefundService.queryRefund.mockResolvedValue({
      refundId: 'wx-refund-005',
      status: 'SUCCESS',
    });

    jest.useFakeTimers();
    try {
      const pending = refundWechatFlowService.initiateMerchantRejectRefund({
        user: { id: 201 } as never,
        orderId: 1001,
        storeId: 11,
        version: 1,
        reason: '商家拒单',
        paidAmount: 2500,
        paymentAttempt: {
          id: 801,
          merchantPaymentNo: 'SO123-WX1A2B',
          providerTransactionId: 'txn-123',
        },
      });
      await jest.advanceTimersByTimeAsync(1_500);
      await pending;
    } finally {
      jest.useRealTimers();
    }

    // 补查到 SUCCESS → 同一次请求内完成闭环，不再留「退款中」
    expect(wechatRefundService.queryRefund).toHaveBeenCalledWith({
      storeId: 11,
      orderNo: 'SO123-WX1A2B',
      refundNo: 'SR20260819005',
    });
    expect(
      refundService.markRefundTaskSucceededInTransaction,
    ).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ providerRefundId: 'wx-refund-005' }),
    );
    expect(refundService.markRefundTaskProcessing).not.toHaveBeenCalled();
  });

  it('退款结果查单确认 SUCCESS：补落已退款并推送完成事件', async () => {
    prismaService.scanOrderRefundTask.findMany.mockResolvedValue([
      {
        orderId: 1001,
        refundNo: 'SR1',
        merchantPaymentNo: 'SO123-WX1A2B',
        order: { storeId: 11 },
      },
    ]);
    // 调用顺序：① 判断订单是否仍在退款中 ② 事务内读回退款完成快照
    prismaService.scanOrders.findUnique
      .mockResolvedValueOnce({
        id: 1001,
        storeId: 11,
        version: 3,
        status: 'refunding',
        paymentStatus: 'refunding',
      })
      .mockResolvedValueOnce({
        id: 1001,
        storeId: 11,
        sessionId: 55,
        status: 'rejected',
        paymentStatus: 'refunded',
        fulfillmentStatus: 'closed',
        pickupNumber: null,
        refundTasks: [],
      });
    prismaService.scanOrders.updateMany.mockResolvedValue({ count: 1 });
    wechatRefundService.queryRefund.mockResolvedValue({
      refundId: 'wx-refund-009',
      status: 'SUCCESS',
    });

    const summary = await refundWechatFlowService.reconcileProcessingRefunds();

    expect(wechatRefundService.queryRefund).toHaveBeenCalledWith({
      storeId: 11,
      orderNo: 'SO123-WX1A2B',
      refundNo: 'SR1',
    });
    expect(summary).toEqual(
      expect.objectContaining({ scanned: 1, settled: 1, failed: 0 }),
    );
    expect(
      refundService.markRefundTaskSucceededInTransaction,
    ).toHaveBeenCalled();
    expect(realtimeService.publishOrderStatusChanged).toHaveBeenCalled();
  });

  it('退款结果 ABNORMAL：任务落 failed 并告警，订单保持退款中', async () => {
    prismaService.scanOrderRefundTask.findMany.mockResolvedValue([
      {
        orderId: 1001,
        refundNo: 'SR2',
        merchantPaymentNo: 'SO123-WX1A2B',
        order: { storeId: 11 },
      },
    ]);
    prismaService.scanOrders.findUnique.mockResolvedValue({
      id: 1001,
      storeId: 11,
      version: 3,
      status: 'refunding',
      paymentStatus: 'refunding',
    });
    wechatRefundService.queryRefund.mockResolvedValue({
      refundId: 'wx-refund-010',
      status: 'ABNORMAL',
    });

    const summary = await refundWechatFlowService.reconcileProcessingRefunds();

    expect(refundService.markRefundTaskFailedPermanently).toHaveBeenCalledWith(
      1001,
      'SR2',
      expect.stringContaining('ABNORMAL'),
    );
    expect(alertService.send).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'error',
        title: expect.stringContaining('需人工处理'),
      }),
    );
    expect(summary.failed).toBe(1);
    // 未出款不能落已退款
    expect(
      refundService.markRefundTaskSucceededInTransaction,
    ).not.toHaveBeenCalled();
  });

  it('退款查单返回 NOT_FOUND：退回可重试，下一轮重新发起', async () => {
    prismaService.scanOrderRefundTask.findMany.mockResolvedValue([
      {
        orderId: 1001,
        refundNo: 'SR3',
        merchantPaymentNo: 'SO123-WX1A2B',
        order: { storeId: 11 },
      },
    ]);
    prismaService.scanOrders.findUnique.mockResolvedValue({
      id: 1001,
      storeId: 11,
      version: 3,
      status: 'refunding',
      paymentStatus: 'refunding',
    });
    wechatRefundService.queryRefund.mockResolvedValue({
      refundId: '',
      status: 'NOT_FOUND',
    });

    const summary = await refundWechatFlowService.reconcileProcessingRefunds();

    expect(refundService.markRefundTaskRetryable).toHaveBeenCalledWith(
      1001,
      'SR3',
      expect.stringContaining('无此退款单'),
    );
    expect(summary.pending).toBe(1);
  });

  it('退款回调 SUCCESS：按退款单号找到任务后补落已退款（重复通知幂等）', async () => {
    prismaService.scanOrderRefundTask.findFirst.mockResolvedValue({
      orderId: 1001,
      merchantPaymentNo: 'SO123-WX1A2B',
    });
    // ① 判断订单是否仍在退款中 ② 事务内读回退款完成快照
    prismaService.scanOrders.findUnique
      .mockResolvedValueOnce({
        id: 1001,
        storeId: 11,
        version: 3,
        status: 'refunding',
        paymentStatus: 'refunding',
      })
      .mockResolvedValueOnce({
        id: 1001,
        storeId: 11,
        sessionId: 55,
        status: 'rejected',
        paymentStatus: 'refunded',
        fulfillmentStatus: 'closed',
        pickupNumber: null,
        refundTasks: [],
      });
    prismaService.scanOrders.updateMany.mockResolvedValue({ count: 1 });

    const outcome = await refundWechatFlowService.applyRefundNotifyByRefundNo({
      refundNo: 'SR1',
      status: 'SUCCESS',
      refundId: 'wx-refund-011',
    });

    expect(outcome).toBe('settled');
    expect(
      refundService.markRefundTaskSucceededInTransaction,
    ).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ providerRefundId: 'wx-refund-011' }),
    );

    // 重复通知：订单已不在退款中 → skipped，不再二次冲销
    prismaService.scanOrders.findUnique.mockResolvedValue({
      id: 1001,
      storeId: 11,
      version: 4,
      status: 'rejected',
      paymentStatus: 'refunded',
    });
    const again = await refundWechatFlowService.applyRefundNotifyByRefundNo({
      refundNo: 'SR1',
      status: 'SUCCESS',
      refundId: 'wx-refund-011',
    });
    expect(again).toBe('skipped');
  });

  it('退款回调 ABNORMAL：任务落失败并告警，订单保持退款中', async () => {
    prismaService.scanOrderRefundTask.findFirst.mockResolvedValue({
      orderId: 1001,
      merchantPaymentNo: 'SO123-WX1A2B',
    });
    prismaService.scanOrders.findUnique.mockResolvedValue({
      id: 1001,
      storeId: 11,
      version: 3,
      status: 'refunding',
      paymentStatus: 'refunding',
    });

    const outcome = await refundWechatFlowService.applyRefundNotifyByRefundNo({
      refundNo: 'SR2',
      status: 'ABNORMAL',
    });

    expect(outcome).toBe('manual');
    expect(refundService.markRefundTaskFailedPermanently).toHaveBeenCalledWith(
      1001,
      'SR2',
      expect.stringContaining('ABNORMAL'),
    );
    expect(alertService.send).toHaveBeenCalled();
    expect(
      refundService.markRefundTaskSucceededInTransaction,
    ).not.toHaveBeenCalled();
  });

  it('退款回调找不到任务 / 无微信支付单：直接 skipped', async () => {
    prismaService.scanOrderRefundTask.findFirst.mockResolvedValueOnce(null);
    const missing = await refundWechatFlowService.applyRefundNotifyByRefundNo({
      refundNo: 'SR9',
      status: 'SUCCESS',
    });
    expect(missing).toBe('skipped');

    // 手工补录单的线下退款没有微信支付单，不存在真实渠道回调
    prismaService.scanOrderRefundTask.findFirst.mockResolvedValueOnce({
      orderId: 1002,
      merchantPaymentNo: null,
    });
    const manual = await refundWechatFlowService.applyRefundNotifyByRefundNo({
      refundNo: 'SR10',
      status: 'SUCCESS',
    });
    expect(manual).toBe('skipped');
    expect(
      refundService.markRefundTaskSucceededInTransaction,
    ).not.toHaveBeenCalled();
  });

  it('系统超时退款：微信 API 调用失败时保留人工待处理任务兜底', async () => {
    prismaService.scanOrders.findFirst.mockResolvedValue({
      id: 1001,
      storeId: 11,
      paymentStatus: 'paid',
      paidAmount: 2500,
      manualEntry: false,
      paymentAttempts: [
        {
          id: 801,
          paymentChannel: 'wechat_jsapi',
          merchantPaymentNo: 'SO123-WX1A2B',
          providerTransactionId: 'txn-123',
        },
      ],
    });
    prismaService.scanOrders.updateMany.mockResolvedValue({ count: 1 });
    refundService.createRefundTask.mockResolvedValue('SR20260819002');
    wechatRefundService.requestRefund.mockRejectedValue(
      new Error('微信退款服务暂时不可用，请稍后重试'),
    );

    await expect(
      service.autoRefundByTimeout({
        orderId: 1001,
        storeId: 11,
        version: 2,
        fromStatus: 'pending_acceptance',
        reason: '商家超时未接单，系统自动退款',
      }),
    ).rejects.toThrow('微信退款服务暂时不可用');

    // 任务已创建（manual_pending），订单停留在 refunding，供商家端人工确认兜底
    expect(refundService.createRefundTask).toHaveBeenCalledTimes(1);
    expect(
      refundService.markRefundTaskSucceededInTransaction,
    ).not.toHaveBeenCalled();
  });

  it('系统超时退款：订单不存在时直接返回不处理', async () => {
    prismaService.scanOrders.findFirst.mockResolvedValue(null);

    await service.autoRefundByTimeout({
      orderId: 9999,
      storeId: 11,
      version: 1,
      fromStatus: 'pending_acceptance',
      reason: '商家超时未接单，系统自动退款',
    });

    expect(prismaService.scanOrders.updateMany).not.toHaveBeenCalled();
    expect(balanceRefundService.refund).not.toHaveBeenCalled();
  });

  // ─── autoCloseManualEntryByTimeout：手工单超时关闭 ──────────

  it('手工单待接单超时：置拒绝并释放预留库存，不创建销售单/退款记录且不触发真实退款', async () => {
    prismaService.scanOrders.findFirst.mockResolvedValue({ id: 1001 });
    prismaService.scanOrders.updateMany.mockResolvedValue({ count: 1 });

    await service.autoCloseManualEntryByTimeout({
      orderId: 1001,
      storeId: 11,
      version: 2,
      fromStatus: 'pending_acceptance',
      reason: '商家超时未接单，系统自动退款',
    });

    // 查询限定手工单 + 源状态
    expect(prismaService.scanOrders.findFirst).toHaveBeenCalledWith({
      where: {
        id: 1001,
        storeId: 11,
        status: 'pending_acceptance',
        manualEntry: true,
      },
      select: { id: true },
    });
    // 状态置拒绝 + 释放库存，不创建 SaleOrder / 退款记录
    expect(prismaService.scanOrders.updateMany).toHaveBeenCalledWith({
      where: {
        id: 1001,
        storeId: 11,
        status: 'pending_acceptance',
        version: 2,
      },
      data: {
        status: 'rejected',
        fulfillmentStatus: 'closed',
        version: { increment: 1 },
        rejectReason: expect.stringContaining('商家超时未接单，系统自动退款'),
      },
    });
    expect(stockRestoreService.restoreReservedStock).toHaveBeenCalledTimes(1);
    // 不再写销售记录退款冲销，sales-record 不再出现「已退款」记录
    expect(stockRestoreService.refundSaleOrder).not.toHaveBeenCalled();
    // 不触发真实退款
    expect(balanceRefundService.refund).not.toHaveBeenCalled();
    expect(refundService.createRefundTask).not.toHaveBeenCalled();
    expect(wechatRefundService.requestRefund).not.toHaveBeenCalled();
    // 状态历史标记系统操作
    expect(prismaService.scanOrderStatusHistory.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        fromStatus: 'pending_acceptance',
        toStatus: 'rejected',
        operatorType: 'system',
      }),
    });
    // 推送状态变更
    expect(realtimeService.publishOrderStatusChanged).toHaveBeenCalled();
  });

  it('手工单制作中超时：按 preparing 源状态关闭', async () => {
    prismaService.scanOrders.findFirst.mockResolvedValue({ id: 1001 });
    prismaService.scanOrders.updateMany.mockResolvedValue({ count: 1 });

    await service.autoCloseManualEntryByTimeout({
      orderId: 1001,
      storeId: 11,
      version: 3,
      fromStatus: 'preparing',
      reason: '商家超时未出餐，系统自动退款',
    });

    expect(prismaService.scanOrders.findFirst).toHaveBeenCalledWith({
      where: {
        id: 1001,
        storeId: 11,
        status: 'preparing',
        manualEntry: true,
      },
      select: { id: true },
    });
    expect(prismaService.scanOrders.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 1001, storeId: 11, status: 'preparing', version: 3 },
      }),
    );
  });

  it('手工单超时：订单不存在时直接返回不处理', async () => {
    prismaService.scanOrders.findFirst.mockResolvedValue(null);

    await service.autoCloseManualEntryByTimeout({
      orderId: 9999,
      storeId: 11,
      version: 1,
      fromStatus: 'pending_acceptance',
      reason: '商家超时未接单，系统自动退款',
    });

    expect(prismaService.scanOrders.updateMany).not.toHaveBeenCalled();
    expect(stockRestoreService.restoreReservedStock).not.toHaveBeenCalled();
  });
});
