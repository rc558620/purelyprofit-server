import { Test, TestingModule } from '@nestjs/testing';
import { ConflictException } from '@nestjs/common';
import { ScanOrderStatus } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { ScanOrderingUnpaidOrderClosureService } from '../../../purely-club/scan-ordering/scan-ordering-unpaid-order-closure.service';
import { ScanOrderingOrderRefundBalanceService } from './scan-ordering-order-refund-balance.service';
import { ScanOrderingOrderRejectService } from './scan-ordering-order-reject.service';
import { ScanOrderingOrderRefundWechatService } from './scan-ordering-order-refund-wechat.service';
import { ScanOrderingRefundStockRestoreService } from './scan-ordering-refund-stock-restore.service';
import { ScanOrderingRefundTransitionService } from './scan-ordering-refund-transition.service';
import { ScanOrderingRefundRealtimeService } from './scan-ordering-refund-realtime.service';
import { ScanOrderingVoucherRevocationService } from './scan-ordering-voucher-revocation.service';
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

  const unpaidOrderClosureService = {
    close: jest.fn(),
  };

  const voucherRevocationService = {
    findBoundVoucher: jest.fn().mockResolvedValue(null),
    isExpired: jest.fn().mockReturnValue(false),
    resolveOperator: jest.fn().mockResolvedValue(null),
    revokeInTransaction: jest.fn(),
    applyPostCommit: jest.fn().mockResolvedValue(undefined),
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
    voucherRevocationService.findBoundVoucher.mockResolvedValue(null);
    voucherRevocationService.isExpired.mockReturnValue(false);
    voucherRevocationService.resolveOperator.mockResolvedValue(null);
    voucherRevocationService.revokeInTransaction.mockReset();
    voucherRevocationService.applyPostCommit.mockResolvedValue(undefined);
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
        {
          provide: ScanOrderingUnpaidOrderClosureService,
          useValue: unpaidOrderClosureService,
        },
        {
          provide: ScanOrderingVoucherRevocationService,
          useValue: voucherRevocationService,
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
    // 普通扫码单的直接拒单只负责分流，库存恢复与销售冲销在退款链路内完成
    expect(stockRestoreService.restoreReservedStock).not.toHaveBeenCalled();
    expect(stockRestoreService.refundSaleOrder).not.toHaveBeenCalled();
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

  it('手工补录单拒单直接关闭：置拒绝、释放库存并记录历史，不创建销售单与退款记录', async () => {
    prismaService.scanOrders.findFirst.mockResolvedValue(
      buildOrder({ manualEntry: true }),
    );

    await service.dispatchRejectFlow(context);

    expect(
      wechatRefundService.initiateMerchantRejectRefund,
    ).not.toHaveBeenCalled();
    expect(balanceRefundService.refund).not.toHaveBeenCalled();
    expect(stockRestoreService.restoreReservedStock).toHaveBeenCalledWith(
      expect.anything(),
      1019,
    );
    // 不再创建 SaleOrder / 写 SaleOrderRefund，sales-record 不再出现「已退款」记录
    expect(stockRestoreService.refundSaleOrder).not.toHaveBeenCalled();
    expect(prismaService.scanOrders.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'rejected',
          fulfillmentStatus: 'closed',
        }),
      }),
    );
    expect(
      transitionService.createOrderStatusHistoryInTransaction,
    ).toHaveBeenCalled();
    expect(realtimeService.publishOrderStatusAfterChange).toHaveBeenCalledWith(
      1019,
    );
  });

  it('纯利宝核销单拒单：有效券原子退券并广播，不使用线下退款原因', async () => {
    const voucher = {
      id: 501,
      orderNo: 'VO202612150001',
      voucherCode: '123456789012',
      paymentChannel: 'wechat',
      expiresAt: new Date(Date.now() + 60_000),
      packageVersion: 2,
      packageName: '双人套餐',
    };
    const outcome = {
      action: 'restored' as const,
      storeId: 37,
      voucherOrderId: 501,
      voucherOrderNo: 'VO202612150001',
      voucherCode: '123456789012',
    };
    prismaService.scanOrders.findFirst.mockResolvedValue(
      buildOrder({ manualEntry: true }),
    );
    voucherRevocationService.findBoundVoucher.mockResolvedValue(voucher);
    voucherRevocationService.isExpired.mockReturnValue(false);
    voucherRevocationService.resolveOperator.mockResolvedValue({
      staffId: 3,
      name: '店长小李',
      role: 'manager',
    });
    voucherRevocationService.revokeInTransaction.mockResolvedValue(outcome);

    await service.dispatchRejectFlow(context);

    const updateArgs = prismaService.scanOrders.updateMany.mock.calls[0][0] as {
      data: { rejectReason: string };
    };
    expect(updateArgs.data.rejectReason).toContain('原券已退回待使用');
    expect(updateArgs.data.rejectReason).not.toContain('线下退还');
    expect(voucherRevocationService.revokeInTransaction).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        storeId: 37,
        scanOrderId: 1019,
        voucher,
        reasonType: 'scan_order_rejected',
        operatorType: 'merchant',
        operator: { staffId: 3, name: '店长小李', role: 'manager' },
        baseReason: '商品售罄',
      }),
    );
    expect(voucherRevocationService.applyPostCommit).toHaveBeenCalledWith(
      outcome,
    );
    // 纯利宝团购拒单是退券（或过期原路退款），不产生销售记录的「已退款」记录
    expect(stockRestoreService.refundSaleOrder).not.toHaveBeenCalled();
  });

  it('纯利宝核销单拒单：撤销时券已过期则走原路退款结果且保留审计', async () => {
    const voucher = {
      id: 501,
      orderNo: 'VO202612150001',
      voucherCode: '123456789012',
      paymentChannel: 'balance',
      expiresAt: new Date(Date.now() - 60_000),
      packageVersion: 2,
      packageName: '双人套餐',
    };
    const outcome = {
      action: 'refund' as const,
      storeId: 37,
      voucherOrderId: 501,
      voucherOrderNo: 'VO202612150001',
      voucherCode: '123456789012',
      refundNo: 'RFVO202612150001',
    };
    prismaService.scanOrders.findFirst.mockResolvedValue(
      buildOrder({ manualEntry: true }),
    );
    voucherRevocationService.findBoundVoucher.mockResolvedValue(voucher);
    voucherRevocationService.isExpired.mockReturnValue(true);
    voucherRevocationService.resolveOperator.mockResolvedValue(null);
    voucherRevocationService.revokeInTransaction.mockResolvedValue(outcome);

    await service.dispatchRejectFlow(context);

    const updateArgs = prismaService.scanOrders.updateMany.mock.calls[0][0] as {
      data: { rejectReason: string };
    };
    expect(updateArgs.data.rejectReason).toContain('原券已过期');
    expect(updateArgs.data.rejectReason).toContain('按原支付渠道退款');
    expect(voucherRevocationService.revokeInTransaction).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        reasonType: 'scan_order_rejected',
        operator: null,
      }),
    );
    expect(voucherRevocationService.applyPostCommit).toHaveBeenCalledWith(
      outcome,
    );
    expect(stockRestoreService.refundSaleOrder).not.toHaveBeenCalled();
  });

  it('纯利宝核销单超时关闭：券按超时原因撤销，不创建销售单与退款记录', async () => {
    const voucher = {
      id: 501,
      orderNo: 'VO202612150001',
      voucherCode: '123456789012',
      paymentChannel: 'wechat',
      expiresAt: new Date(Date.now() + 60_000),
      packageVersion: 2,
      packageName: '双人套餐',
    };
    const outcome = {
      action: 'restored' as const,
      storeId: 37,
      voucherOrderId: 501,
      voucherOrderNo: 'VO202612150001',
      voucherCode: '123456789012',
    };
    const systemUser = { id: 0 } as unknown as AuthenticatedUser;
    prismaService.scanOrders.findFirst.mockResolvedValue({
      orderNo: 'SO202612150001',
    });
    voucherRevocationService.findBoundVoucher.mockResolvedValue(voucher);
    voucherRevocationService.isExpired.mockReturnValue(false);
    voucherRevocationService.revokeInTransaction.mockResolvedValue(outcome);

    await service.closeManualEntryOrder(
      {
        user: systemUser,
        orderId: 1019,
        storeId: 37,
        version: 2,
        reason: '商家超时未出餐，系统自动退款',
      },
      ScanOrderStatus.preparing,
      'system',
    );

    expect(stockRestoreService.restoreReservedStock).toHaveBeenCalledWith(
      expect.anything(),
      1019,
    );
    expect(stockRestoreService.refundSaleOrder).not.toHaveBeenCalled();
    expect(voucherRevocationService.revokeInTransaction).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        storeId: 37,
        scanOrderId: 1019,
        voucher,
        reasonType: 'scan_order_timeout',
        operatorType: 'system',
      }),
    );
    expect(voucherRevocationService.applyPostCommit).toHaveBeenCalledWith(
      outcome,
    );
  });

  it('旧关闭事件命中 0 行时回滚，不撤销已再次核销的新券绑定', async () => {
    prismaService.scanOrders.findFirst.mockResolvedValue(
      buildOrder({ manualEntry: true }),
    );
    prismaService.scanOrders.updateMany.mockResolvedValue({ count: 0 });
    voucherRevocationService.findBoundVoucher.mockResolvedValue({
      id: 501,
      orderNo: 'VO202612150001',
      voucherCode: '123456789012',
      paymentChannel: 'wechat',
      expiresAt: new Date(Date.now() + 60_000),
      packageVersion: 2,
      packageName: '双人套餐',
    });

    await expect(service.dispatchRejectFlow(context)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(voucherRevocationService.revokeInTransaction).not.toHaveBeenCalled();
    expect(voucherRevocationService.applyPostCommit).not.toHaveBeenCalled();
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
