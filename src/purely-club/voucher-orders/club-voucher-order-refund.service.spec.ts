// 余额回补口径的回归用例：账目字段必须与结算时同口径反向冲减
// 回补逻辑已抽到 club-voucher-order-refund-restore.helper.ts（与商家拒绝链路共用）
import { BadRequestException } from '@nestjs/common';
import { restoreVoucherBalance } from './club-voucher-order-refund-restore.helper';
import { ClubVoucherOrderRefundService } from './club-voucher-order-refund.service';

describe('ClubVoucherOrderRefundService.restoreBalance', () => {
  /**
   * 事务桩：`$queryRaw` 返回一行 = 原子回滚命中。
   * 返回的 total_spent 与 tier 保持自洽，避免跨档触发额外的 tier 写回。
   */
  const buildTx = () => ({
    $queryRaw: jest
      .fn()
      .mockResolvedValue([
        { total_spent: 0, visit_count: 0, balance: 0, tier: 'regular' },
      ]),
    marketingCustomer: {
      findFirst: jest.fn().mockResolvedValue({
        id: 324,
        points: 0,
      }),
      update: jest.fn().mockResolvedValue(undefined),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    marketingConsumption: {
      create: jest.fn().mockResolvedValue({ id: 1 }),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    marketingPointsRecord: { create: jest.fn().mockResolvedValue({ id: 1 }) },
    marketingMemberLevelSetting: {
      findUnique: jest.fn().mockResolvedValue(null),
    },
  });

  const order = {
    id: 167,
    orderNo: 'VC20261019002138341A586',
    storeId: 42,
    customerId: 324,
    productId: 18,
    productName: '男士清爽护理',
    pointsUsed: 3520,
    quantity: 1,
    paidAmountFen: 3520,
    pointsDeductFen: 3520,
    pointsAwarded: 0,
  };

  const deltasOf = (tx: ReturnType<typeof buildTx>): unknown[] =>
    tx.$queryRaw.mock.calls[0].slice(1) as unknown[];

  it('退款时按实付 + 积分抵扣同口径原子回滚，且不写负向消费流水', async () => {
    const tx = buildTx();

    await restoreVoucherBalance(
      tx as unknown as Parameters<typeof restoreVoucherBalance>[0],
      order,
    );

    // 消费流水是既有事实（amount >= 0 约束），退款不写负数流水，
    // 展示侧由退款单据冲减（computeCustomerConsumptionStats）
    expect(tx.marketingConsumption.create).not.toHaveBeenCalled();

    // 余额退回 3520、积分增量 0、累计消费回滚 -(3520+3520)、到店次数 -1，四个增量一次原子写
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    expect(deltasOf(tx).slice(0, 4)).toEqual([3520, 0, -7040, -1]);
    // 回滚改走增量语义，不再用读到的旧值做绝对赋值
    expect(tx.marketingCustomer.update).not.toHaveBeenCalled();
  });

  it('积分抵扣为 0 时仍按实付金额冲减', async () => {
    const tx = buildTx();

    await restoreVoucherBalance(
      tx as unknown as Parameters<typeof restoreVoucherBalance>[0],
      {
        ...order,
        paidAmountFen: 7040,
        pointsDeductFen: 0,
        pointsUsed: 0,
      },
    );

    expect(tx.marketingConsumption.create).not.toHaveBeenCalled();
    expect(deltasOf(tx).slice(0, 4)).toEqual([7040, 0, -7040, -1]);
  });

  it('微信支付新订单退款：按 orderNo 命中消费流水后回滚会员指标，但不退余额', async () => {
    const tx = buildTx();
    tx.marketingConsumption.findFirst.mockResolvedValue({ id: 1 });

    await restoreVoucherBalance(
      tx as unknown as Parameters<typeof restoreVoucherBalance>[0],
      order,
      'wechat',
    );

    expect(tx.marketingConsumption.findFirst).toHaveBeenCalledWith({
      where: { customerId: order.customerId, orderNo: order.orderNo },
      select: { id: true },
    });
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    // 非余额渠道：余额增量 0、累计消费 -(3520+3520)、到店次数 -1
    expect(deltasOf(tx).slice(0, 4)).toEqual([0, 0, -7040, -1]);
  });

  it('历史微信券退款：无消费流水时不动会员指标，避免误冲减', async () => {
    const tx = buildTx();
    tx.marketingConsumption.findFirst.mockResolvedValue(null);

    await restoreVoucherBalance(
      tx as unknown as Parameters<typeof restoreVoucherBalance>[0],
      { ...order, paidAmountFen: 7040, pointsDeductFen: 0 },
      'wechat',
    );

    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });
});

describe('ClubVoucherOrderRefundService.continueRevokedExpiredRefund', () => {
  const buildHarness = (orderOverrides: Record<string, unknown> = {}) => {
    const order = {
      id: 501,
      orderNo: 'VO202612150001',
      storeId: 7,
      customerId: null,
      productId: 21,
      productName: '双人套餐',
      quantity: 2,
      paidAmountFen: 8800,
      pointsUsed: 0,
      pointsDeductFen: 0,
      pointsAwarded: 0,
      paymentChannel: 'wechat',
      status: 'pending',
      refundNo: 'RFVO202612150001',
      voucherCode: '123456789012',
      ...orderOverrides,
    };
    const tx = {
      clubVoucherOrder: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      marketingProduct: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      marketingCustomer: {
        findFirst: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
      },
      marketingPointsRecord: { create: jest.fn() },
      marketingConsumption: { create: jest.fn() },
      marketingMemberLevelSetting: { findUnique: jest.fn() },
    };
    const prisma = {
      clubVoucherOrder: {
        findUnique: jest
          .fn()
          .mockResolvedValueOnce(order)
          .mockResolvedValueOnce({
            orderNo: order.orderNo,
            voucherCode: order.voucherCode,
            paidAmountFen: order.paidAmountFen,
            refundAt: new Date('2026-12-15T12:00:00.000Z'),
            refundAmountFen: order.paidAmountFen,
            rejectedAt: null,
            rejectedByStaffName: null,
          }),
        updateMany: tx.clubVoucherOrder.updateMany,
      },
      $transaction: jest.fn(
        async (callback: (client: unknown) => unknown) => await callback(tx),
      ),
    };
    const wechatRefundService = {
      requestRefund: jest.fn(),
      queryRefund: jest.fn(),
    };
    const realtimeService = {
      publishVoucherOrderStatusChanged: jest.fn(),
    };
    const service = new ClubVoucherOrderRefundService(
      prisma as never,
      wechatRefundService as never,
      realtimeService as never,
    );
    return { service, prisma, tx, wechatRefundService, realtimeService };
  };

  const params = {
    orderId: 501,
    refundNo: 'RFVO202612150001',
    reason: '纯利宝团购券核销撤销（原券已过期），按原支付渠道退款',
    logLabel: '纯利宝团购券过期撤销退款成功',
  };

  it('微信渠道：复用已占位 refundNo 发起退款，成功后落终态并广播 refunded', async () => {
    const { service, prisma, tx, wechatRefundService, realtimeService } =
      buildHarness();
    wechatRefundService.requestRefund.mockResolvedValue({
      status: 'SUCCESS',
      refundId: 'wx-refund-1',
    });

    await service.continueRevokedExpiredRefund(params);

    expect(wechatRefundService.requestRefund).toHaveBeenCalledWith({
      storeId: 7,
      orderNo: 'VO202612150001',
      refundNo: 'RFVO202612150001',
      totalFen: 8800,
      refundFen: 8800,
      reason: params.reason,
    });
    expect(tx.clubVoucherOrder.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: 501,
          refundNo: 'RFVO202612150001',
          usedSessionId: null,
          usedScanOrderId: null,
        }),
        data: expect.objectContaining({
          status: 'refunded',
          refundAmountFen: 8800,
          refundChannel: 'wechat',
          refundNo: 'RFVO202612150001',
        }),
      }),
    );
    expect(
      realtimeService.publishVoucherOrderStatusChanged,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        storeId: 7,
        orderNo: 'VO202612150001',
        status: 'refunding',
      }),
    );
    expect(
      realtimeService.publishVoucherOrderStatusChanged,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        storeId: 7,
        orderNo: 'VO202612150001',
        status: 'refunded',
      }),
    );
    // 事务内已占位，不再额外用 updateMany 抢占位（只允许落终态那次更新）
    expect(prisma.clubVoucherOrder.updateMany).toHaveBeenCalledTimes(1);
  });

  it('余额渠道：直接落终态并回补余额/积分，不调用微信退款', async () => {
    const { service, tx, wechatRefundService, realtimeService } = buildHarness({
      paymentChannel: 'balance',
      customerId: null,
    });

    await service.continueRevokedExpiredRefund(params);

    expect(wechatRefundService.requestRefund).not.toHaveBeenCalled();
    expect(tx.clubVoucherOrder.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'refunded',
          refundChannel: 'balance',
          refundNo: 'RFVO202612150001',
        }),
      }),
    );
    expect(
      realtimeService.publishVoucherOrderStatusChanged,
    ).toHaveBeenCalledWith(expect.objectContaining({ status: 'refunded' }));
  });

  it('实付 0 元微信订单：不调用微信退款，直接落终态并回补积分/库存', async () => {
    const { service, tx, wechatRefundService, realtimeService } = buildHarness({
      paymentChannel: 'wechat',
      paidAmountFen: 0,
      customerId: null,
    });

    await service.continueRevokedExpiredRefund(params);

    expect(wechatRefundService.requestRefund).not.toHaveBeenCalled();
    expect(wechatRefundService.queryRefund).not.toHaveBeenCalled();
    expect(tx.clubVoucherOrder.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'refunded',
          refundAmountFen: 0,
          refundChannel: 'wechat',
          refundNo: 'RFVO202612150001',
        }),
      }),
    );
    expect(tx.marketingProduct.updateMany).toHaveBeenCalledWith({
      where: { id: 21 },
      data: { stock: { increment: 2 } },
    });
    expect(
      realtimeService.publishVoucherOrderStatusChanged,
    ).toHaveBeenCalledWith(expect.objectContaining({ status: 'refunded' }));
  });

  it('测试模式手动确认支付订单（dev- 交易号）：不调用微信退款，直接本地落终态', async () => {
    const { service, tx, wechatRefundService, realtimeService } = buildHarness({
      transactionId: 'dev-VO202612150001',
      customerId: null,
    });

    await service.continueRevokedExpiredRefund(params);

    expect(wechatRefundService.requestRefund).not.toHaveBeenCalled();
    expect(wechatRefundService.queryRefund).not.toHaveBeenCalled();
    expect(tx.clubVoucherOrder.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'refunded',
          refundChannel: 'wechat',
          refundNo: 'RFVO202612150001',
        }),
      }),
    );
    expect(
      realtimeService.publishVoucherOrderStatusChanged,
    ).toHaveBeenCalledWith(expect.objectContaining({ status: 'refunded' }));
  });

  it('占位不匹配或已完成时不重复发起退款', async () => {
    const { service, prisma, wechatRefundService } = buildHarness({
      refundNo: 'RFOTHER',
    });

    await service.continueRevokedExpiredRefund(params);

    expect(wechatRefundService.requestRefund).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('微信退款受理中保留占位并抛出处理中（不重复退款）', async () => {
    const { service, tx, wechatRefundService } = buildHarness();
    wechatRefundService.requestRefund.mockResolvedValue({
      status: 'PROCESSING',
      refundId: 'wx-refund-2',
    });
    wechatRefundService.queryRefund.mockResolvedValue({
      status: 'PROCESSING',
      refundId: 'wx-refund-2',
    });

    await expect(service.continueRevokedExpiredRefund(params)).rejects.toThrow(
      '退款处理中',
    );
    expect(tx.clubVoucherOrder.updateMany).not.toHaveBeenCalled();
  });
});

describe('ClubVoucherOrderRefundService 中断退款状态处置', () => {
  const interruptOrder = {
    id: 71,
    orderNo: 'VC20261129000001',
    storeId: 11,
    userId: 7,
    customerId: 3,
    productId: 21,
    quantity: 1,
    paidAmountFen: 9900,
    pointsUsed: 0,
    pointsDeductFen: 0,
    pointsAwarded: 0,
    paymentChannel: 'wechat',
    status: 'pending',
    // 非空 = 上次退款已占位但未落终态
    refundNo: 'RFVC20261129000001',
  };

  const buildService = () => {
    const prisma = {
      clubVoucherOrder: {
        findFirst: jest.fn().mockResolvedValue(interruptOrder),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const wechatRefundService = {
      queryRefund: jest.fn(),
      requestRefund: jest.fn(),
    };
    const realtimeService = {
      publishVoucherOrderStatusChanged: jest.fn(),
    };
    const service = new ClubVoucherOrderRefundService(
      prisma as never,
      wechatRefundService as never,
      realtimeService as never,
    );
    return { service, prisma, wechatRefundService };
  };

  const currentContext = { user: { id: 7 } } as never;

  it('ABNORMAL 保留退款占位，不把券释放回可用', async () => {
    const { service, prisma, wechatRefundService } = buildService();
    wechatRefundService.queryRefund.mockResolvedValue({
      status: 'ABNORMAL',
      refundId: '',
    });

    await expect(
      service.refundVoucherOrder(currentContext, interruptOrder.orderNo),
    ).rejects.toBeInstanceOf(BadRequestException);

    // 释放占位的唯一写法是 updateMany({ data: { refundNo: null } })
    expect(prisma.clubVoucherOrder.updateMany).not.toHaveBeenCalled();
  });

  it('UNKNOWN 同样保留占位（未确认不能当成未出款）', async () => {
    const { service, prisma, wechatRefundService } = buildService();
    wechatRefundService.queryRefund.mockResolvedValue({
      status: 'UNKNOWN',
      refundId: '',
    });

    await expect(
      service.refundVoucherOrder(currentContext, interruptOrder.orderNo),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(prisma.clubVoucherOrder.updateMany).not.toHaveBeenCalled();
  });

  it('CLOSED 明确未出款时释放占位并清掉拒单归因', async () => {
    const { service, prisma, wechatRefundService } = buildService();
    wechatRefundService.queryRefund.mockResolvedValue({
      status: 'CLOSED',
      refundId: '',
    });

    await expect(
      service.refundVoucherOrder(currentContext, interruptOrder.orderNo),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(prisma.clubVoucherOrder.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          refundNo: null,
          rejectedAt: null,
          rejectedByStaffName: null,
        }),
      }),
    );
  });
});
