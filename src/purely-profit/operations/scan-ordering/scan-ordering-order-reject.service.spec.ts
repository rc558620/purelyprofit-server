import { Test, TestingModule } from '@nestjs/testing';
import { ConflictException } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { CacheInvalidatorService } from '../../../redis/invalidator';
import { ScanOrderingUnpaidOrderClosureService } from '../../../purely-club/scan-ordering/scan-ordering-unpaid-order-closure.service';
import { ScanOrderingOrderRefundBalanceService } from './scan-ordering-order-refund-balance.service';
import { ScanOrderingOrderRejectService } from './scan-ordering-order-reject.service';
import { ScanOrderingOrderRefundWechatService } from './scan-ordering-order-refund-wechat.service';
import { ScanOrderingRefundStockRestoreService } from './scan-ordering-refund-stock-restore.service';
import { ScanOrderingRefundTransitionService } from './scan-ordering-refund-transition.service';
import { ScanOrderingRefundRealtimeService } from './scan-ordering-refund-realtime.service';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';

/**
 * 商家拒单分流回归：
 *
 * 历史缺陷——分流条件写成「余额渠道 || 非生产环境」，导致联调环境里
 * 一笔真实微信支付（wechat_jsapi）订单被送进余额退款分支，
 * 因不存在余额支付流水而 409「未找到原余额支付记录，无法退款」。
 * 现在分流只认订单自身的支付渠道，与环境无关。
 */
describe('ScanOrderingOrderRejectService.dispatchRejectFlow', () => {
  let service: ScanOrderingOrderRejectService;

  const user = { id: 201 } as unknown as AuthenticatedUser;
  const context = {
    user,
    orderId: 1019,
    storeId: 37,
    version: 1,
    reason: '商品售罄',
  };

  const prismaService = {
    $transaction: jest.fn(),
    scanOrders: {
      findFirst: jest.fn(),
      updateMany: jest.fn(),
      findUnique: jest.fn(),
      findUniqueOrThrow: jest.fn(),
    },
  };

  const wechatRefundService = {
    initiateMerchantRejectRefund: jest.fn(),
  };

  const balanceRefundService = { refund: jest.fn() };

  const stockRestoreService = {
    restoreReservedStock: jest.fn(),
    refundSaleOrder: jest.fn(),
  };

  const transitionService = {
    markOrderRefunding: jest.fn(),
    createOrderStatusHistoryInTransaction: jest.fn(),
  };

  const realtimeService = {
    publishOrderStatusAfterChange: jest.fn(),
    publishRefundCompleted: jest.fn(),
  };

  const cacheInvalidatorService = {
    invalidateSalesDerived: jest.fn(),
  };

  const unpaidOrderClosureService = {
    close: jest.fn(),
  };

  /** 构造可拒单订单查询结果 */
  const buildOrder = (overrides: Record<string, unknown> = {}) => ({
    id: 1019,
    status: 'pending_acceptance',
    paymentStatus: 'paid',
    paidAmount: 1,
    manualEntry: false,
    paymentAttempts: [],
    ...overrides,
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    prismaService.$transaction.mockImplementation(
      async (callback: (tx: typeof prismaService) => Promise<unknown>) =>
        callback(prismaService),
    );
    prismaService.scanOrders.updateMany.mockResolvedValue({ count: 1 });
    wechatRefundService.initiateMerchantRejectRefund.mockResolvedValue(
      undefined,
    );
    balanceRefundService.refund.mockResolvedValue({ id: 1019 });
    stockRestoreService.restoreReservedStock.mockResolvedValue(undefined);
    stockRestoreService.refundSaleOrder.mockResolvedValue(undefined);
    transitionService.markOrderRefunding.mockResolvedValue(undefined);
    transitionService.createOrderStatusHistoryInTransaction.mockResolvedValue(
      undefined,
    );
    realtimeService.publishOrderStatusAfterChange.mockResolvedValue(undefined);
    cacheInvalidatorService.invalidateSalesDerived.mockResolvedValue(undefined);
    unpaidOrderClosureService.close.mockResolvedValue({
      orderId: 1020,
      storeId: 37,
      sessionId: null,
      status: 'cancelled',
      paymentStatus: 'unpaid',
      fulfillmentStatus: 'closed',
    });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ScanOrderingOrderRejectService,
        { provide: PrismaService, useValue: prismaService },
        {
          provide: ScanOrderingOrderRefundWechatService,
          useValue: wechatRefundService,
        },
        {
          provide: ScanOrderingOrderRefundBalanceService,
          useValue: balanceRefundService,
        },
        {
          provide: ScanOrderingRefundStockRestoreService,
          useValue: stockRestoreService,
        },
        {
          provide: ScanOrderingRefundTransitionService,
          useValue: transitionService,
        },
        {
          provide: ScanOrderingRefundRealtimeService,
          useValue: realtimeService,
        },
        { provide: CacheInvalidatorService, useValue: cacheInvalidatorService },
        {
          provide: ScanOrderingUnpaidOrderClosureService,
          useValue: unpaidOrderClosureService,
        },
      ],
    }).compile();

    service = module.get<ScanOrderingOrderRejectService>(
      ScanOrderingOrderRejectService,
    );
  });

  it('微信支付订单走退款任务流，不再误入余额退款分支', async () => {
    prismaService.scanOrders.findFirst.mockResolvedValue(
      buildOrder({
        paymentAttempts: [
          {
            id: 891,
            paymentChannel: 'wechat_jsapi',
            merchantPaymentNo: 'SO1795954631116A277C6-1F2E3D4C',
            providerTransactionId: '4500000526202611295121023825',
          },
        ],
      }),
    );

    await service.dispatchRejectFlow(context);

    // 商家点「确认拒绝」即发起真实微信退款（不再需要事后确认退款完成）
    expect(
      wechatRefundService.initiateMerchantRejectRefund,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        orderId: 1019,
        storeId: 37,
        version: 1,
        reason: '商品售罄',
        paidAmount: 1,
        paymentAttempt: expect.objectContaining({
          id: 891,
          paymentChannel: 'wechat_jsapi',
          merchantPaymentNo: 'SO1795954631116A277C6-1F2E3D4C',
        }),
      }),
    );
    expect(balanceRefundService.refund).not.toHaveBeenCalled();
  });

  it('储值余额订单原路退回，不创建退款任务', async () => {
    prismaService.scanOrders.findFirst.mockResolvedValue(
      buildOrder({
        paymentAttempts: [{ id: 900, paymentChannel: 'marketing_balance' }],
      }),
    );

    await service.dispatchRejectFlow(context);

    expect(balanceRefundService.refund).toHaveBeenCalledWith(
      expect.objectContaining({ orderId: 1019, storeId: 37, version: 1 }),
      user,
    );
    expect(
      wechatRefundService.initiateMerchantRejectRefund,
    ).not.toHaveBeenCalled();
  });

  it('历史 balance 渠道值同样按余额退款处理', async () => {
    prismaService.scanOrders.findFirst.mockResolvedValue(
      buildOrder({ paymentAttempts: [{ id: 901, paymentChannel: 'balance' }] }),
    );

    await service.dispatchRejectFlow(context);

    expect(balanceRefundService.refund).toHaveBeenCalledTimes(1);
    expect(
      wechatRefundService.initiateMerchantRejectRefund,
    ).not.toHaveBeenCalled();
  });

  it('未支付订单直接关闭并释放预留库存，不进入任何退款分支', async () => {
    prismaService.scanOrders.findFirst.mockResolvedValue(
      buildOrder({ paymentStatus: 'unpaid' }),
    );

    await service.dispatchRejectFlow(context);

    expect(balanceRefundService.refund).not.toHaveBeenCalled();
    expect(
      wechatRefundService.initiateMerchantRejectRefund,
    ).not.toHaveBeenCalled();
    expect(stockRestoreService.restoreReservedStock).toHaveBeenCalledWith(
      expect.anything(),
      1019,
    );
    expect(realtimeService.publishOrderStatusAfterChange).toHaveBeenCalledWith(
      1019,
    );
  });

  it('待支付订单点拒绝走未支付关单，不再因状态不匹配 409', async () => {
    prismaService.scanOrders.findFirst.mockResolvedValue(
      buildOrder({ status: 'pending_payment', paymentStatus: 'unpaid' }),
    );

    await service.dispatchRejectFlow(context);

    expect(unpaidOrderClosureService.close).toHaveBeenCalledWith({
      orderId: 1019,
      expectedVersion: 1,
      operatorType: 'merchant',
      operatorId: user.id,
      reason: '商品售罄',
    });
    // 待支付订单未收款：不得进入拒单关单（pending_acceptance 口径）或任何退款分支
    expect(prismaService.scanOrders.updateMany).not.toHaveBeenCalled();
    expect(
      wechatRefundService.initiateMerchantRejectRefund,
    ).not.toHaveBeenCalled();
    expect(balanceRefundService.refund).not.toHaveBeenCalled();
  });

  it('待支付关单命中 0 行（已被支付/已取消）时抛 ConflictException', async () => {
    prismaService.scanOrders.findFirst.mockResolvedValue(
      buildOrder({ status: 'pending_payment', paymentStatus: 'unpaid' }),
    );
    unpaidOrderClosureService.close.mockResolvedValue(null);

    await expect(service.dispatchRejectFlow(context)).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  it('手工补录单拒单直接关闭并冲销销售单，不进入退款任务流', async () => {
    prismaService.scanOrders.findFirst.mockResolvedValue(
      buildOrder({ manualEntry: true }),
    );

    await service.dispatchRejectFlow(context);

    expect(
      wechatRefundService.initiateMerchantRejectRefund,
    ).not.toHaveBeenCalled();
    expect(balanceRefundService.refund).not.toHaveBeenCalled();
    expect(stockRestoreService.refundSaleOrder).toHaveBeenCalledWith(
      expect.anything(),
      1019,
      user,
    );
  });

  it('订单不存在时抛 NotFoundException', async () => {
    prismaService.scanOrders.findFirst.mockResolvedValue(null);

    await expect(service.dispatchRejectFlow(context)).rejects.toThrow(
      '扫码点餐订单不存在',
    );
  });

  it('未支付订单状态已被并发推进时抛 ConflictException', async () => {
    prismaService.scanOrders.findFirst.mockResolvedValue(
      buildOrder({ paymentStatus: 'unpaid' }),
    );
    prismaService.scanOrders.updateMany.mockResolvedValue({ count: 0 });

    await expect(service.dispatchRejectFlow(context)).rejects.toBeInstanceOf(
      ConflictException,
    );
  });
});
