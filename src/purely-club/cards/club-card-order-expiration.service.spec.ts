// 购卡订单超时安全关单编排回归测试（#1）
import { ClubCardOrderExpirationService } from './club-card-order-expiration.service';

const NOW = new Date('2026-12-27T12:00:00.000Z');
const DUE_ORDER = {
  id: 900,
  orderNo: 'MC202612270001',
  storeId: 11,
  amount: 19900,
  prepayAttemptNos: ['MC202612270001-P01', 'MC202612270001-P02'],
};

const createHarness = (dueOrders: Array<typeof DUE_ORDER> = [DUE_ORDER]) => {
  const prisma = {
    memberCardOrder: {
      findMany: jest.fn().mockResolvedValue(dueOrders),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
  };
  const transactionService = {
    closeOrder: jest.fn().mockResolvedValue('closed'),
  };
  const wechatVerifyService = {
    confirmPaidOnWechat: jest.fn().mockResolvedValue(null),
  };
  const settlementService = {
    settlePaidOrder: jest.fn().mockResolvedValue({ settled: true }),
  };
  const attemptNoService = {
    listAllAttemptOrderNos: jest
      .fn()
      .mockResolvedValue([...DUE_ORDER.prepayAttemptNos].reverse()),
  };
  const alertService = {
    send: jest.fn().mockResolvedValue(undefined),
  };
  const service = new ClubCardOrderExpirationService(
    prisma as never,
    transactionService as never,
    wechatVerifyService as never,
    settlementService as never,
    attemptNoService as never,
    alertService as never,
  );
  return {
    service,
    prisma,
    transactionService,
    wechatVerifyService,
    settlementService,
    attemptNoService,
    alertService,
  };
};

describe('ClubCardOrderExpirationService', () => {
  it('所有尝试单号与基准单号均确认关闭后才翻转本地 closed', async () => {
    const h = createHarness();

    await expect(
      h.service.closeExpiredUnpaidOrders({ storeId: 11, now: NOW }),
    ).resolves.toBe(1);

    expect(h.transactionService.closeOrder).toHaveBeenCalledTimes(3);
    const closedOutTradeNos = h.transactionService.closeOrder.mock.calls.map(
      (call) => call[0].orderNo as string,
    );
    expect(closedOutTradeNos.sort()).toEqual(
      ['MC202612270001', 'MC202612270001-P01', 'MC202612270001-P02'].sort(),
    );
    expect(h.prisma.memberCardOrder.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        id: 900,
        status: 'unpaid',
        expiresAt: expect.any(Object),
      }),
      data: { status: 'closed' },
    });
  });

  it('任一尝试单号返回 ORDERPAID 时仍关闭其它候选、不关本地并强核对补落账', async () => {
    const h = createHarness();
    h.transactionService.closeOrder.mockImplementation(
      ({ orderNo }: { orderNo: string }) =>
        Promise.resolve(orderNo === 'MC202612270001-P02' ? 'paid' : 'closed'),
    );
    const verified = {
      transactionId: '4200001',
      paidAtMs: NOW.getTime(),
    };
    h.wechatVerifyService.confirmPaidOnWechat.mockResolvedValue(verified);

    await expect(
      h.service.closeExpiredUnpaidOrders({ orderId: 900, now: NOW }),
    ).resolves.toBe(0);

    expect(h.transactionService.closeOrder).toHaveBeenCalledTimes(3);
    expect(h.wechatVerifyService.confirmPaidOnWechat).toHaveBeenCalledWith({
      scope: 'card',
      storeId: 11,
      outTradeNo: 'MC202612270001-P02',
      expectedAmountFen: 19900,
      force: true,
    });
    expect(h.settlementService.settlePaidOrder).toHaveBeenCalledWith(
      900,
      19900,
      verified,
    );
    expect(h.prisma.memberCardOrder.updateMany).not.toHaveBeenCalled();
  });

  it('两个不同尝试单号都被用户支付（均返回 paid）：补落账首笔并对第二笔多收流水告警退款', async () => {
    const h = createHarness();
    h.transactionService.closeOrder.mockImplementation(
      ({ orderNo }: { orderNo: string }) =>
        Promise.resolve(
          orderNo.endsWith('-P01') || orderNo.endsWith('-P02')
            ? 'paid'
            : 'closed',
        ),
    );
    h.wechatVerifyService.confirmPaidOnWechat.mockImplementation(
      ({ outTradeNo }: { outTradeNo: string }) =>
        Promise.resolve(
          outTradeNo.endsWith('-P01')
            ? { transactionId: 'tx-P01', paidAtMs: NOW.getTime() }
            : { transactionId: 'tx-P02', paidAtMs: NOW.getTime() },
        ),
    );

    await expect(
      h.service.closeExpiredUnpaidOrders({ orderId: 900, now: NOW }),
    ).resolves.toBe(0);

    expect(h.settlementService.settlePaidOrder).toHaveBeenCalledTimes(1);
    expect(h.settlementService.settlePaidOrder).toHaveBeenCalledWith(
      900,
      19900,
      expect.objectContaining({ transactionId: 'tx-P02' }),
    );
    expect(h.alertService.send).toHaveBeenCalledWith(
      expect.objectContaining({
        title: '购卡订单重复支付，需人工退款',
        suppressKey: 'card-duplicate-paid:MC202612270001:tx-P01',
      }),
    );
    expect(h.prisma.memberCardOrder.updateMany).not.toHaveBeenCalled();
  });

  it('任一候选关单结果未知（异常）时保持 unpaid、告警且不写本地关闭', async () => {
    const h = createHarness();
    h.transactionService.closeOrder.mockRejectedValueOnce(
      new Error('wechat timeout'),
    );

    await expect(
      h.service.closeExpiredUnpaidOrders({ storeId: 11, now: NOW }),
    ).resolves.toBe(0);

    expect(h.prisma.memberCardOrder.updateMany).not.toHaveBeenCalled();
    expect(h.alertService.send).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'error',
        suppressKey: 'card-close-failed:MC202612270001',
      }),
    );
  });

  it('并发落账已抢先更新时，条件更新 count=0 不覆盖 paid 且返回 0', async () => {
    const h = createHarness();
    h.prisma.memberCardOrder.updateMany.mockResolvedValue({ count: 0 });

    await expect(
      h.service.closeExpiredUnpaidOrders({ orderId: 900, now: NOW }),
    ).resolves.toBe(0);
  });

  it('未传 storeId/orderId 时拒绝执行，防止误扫全表', async () => {
    const h = createHarness();

    await expect(
      h.service.closeExpiredUnpaidOrders({ now: NOW }),
    ).rejects.toThrow('必须指定 storeId 或 orderId');
    expect(h.prisma.memberCardOrder.findMany).not.toHaveBeenCalled();
  });
});
