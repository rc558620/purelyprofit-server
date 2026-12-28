// 购卡超时关单安全兜底回归测试：迁移窗口降级、后台非阻塞去重、超限购不误报告警
import { ConflictException } from '@nestjs/common';
import { CLUB_CARD_ERROR_CODE, clubCardError } from './club-cards.errors';
import { ClubCardOrderExpirationService } from './club-card-order-expiration.service';

const DUE_ORDER = {
  id: 900,
  orderNo: 'MC202612270099',
  storeId: 11,
  amount: 19900,
  prepayAttemptNos: ['MC202612270099-P01'],
};

const buildService = () => {
  const prisma = {
    memberCardOrder: {
      findMany: jest.fn().mockResolvedValue([DUE_ORDER]),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
  };
  const transactionService = {
    closeOrder: jest.fn().mockResolvedValue('closed'),
  };
  const wechatVerifyService = {
    confirmPaidOnWechat: jest
      .fn()
      .mockResolvedValue({ transactionId: 'tx-1', paidAtMs: Date.now() }),
  };
  const settlementService = {
    settlePaidOrder: jest.fn().mockResolvedValue({ settled: true }),
  };
  const attemptNoService = {
    listAllAttemptOrderNos: jest
      .fn()
      .mockResolvedValue([...DUE_ORDER.prepayAttemptNos]),
  };
  const alertService = { send: jest.fn().mockResolvedValue(undefined) };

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
    settlementService,
    alertService,
  };
};

describe('ClubCardOrderExpirationService 安全兜底', () => {
  it('外层扫描因 prepay_attempt_nos 迁移未执行报错时降级返回 0，不抛异常', async () => {
    const h = buildService();
    h.prisma.memberCardOrder.findMany.mockRejectedValue(
      new Error('P2022 column prepay_attempt_nos does not exist'),
    );

    await expect(
      h.service.closeExpiredUnpaidOrders({ storeId: 11, now: new Date() }),
    ).resolves.toBe(0);
    expect(h.prisma.memberCardOrder.updateMany).not.toHaveBeenCalled();
  });

  it('scheduleBackgroundClose 立即返回不阻塞调用方，且同 key 在途时去重', async () => {
    const h = buildService();
    let resolveScan: ((value: []) => void) | undefined;
    h.prisma.memberCardOrder.findMany.mockImplementation(
      () => new Promise((resolve) => (resolveScan = resolve)),
    );

    h.service.scheduleBackgroundClose({ storeId: 11 });
    h.service.scheduleBackgroundClose({ storeId: 11 });

    expect(h.prisma.memberCardOrder.findMany).toHaveBeenCalledTimes(1);
    resolveScan?.([]);

    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    // 批次完成后 inFlight 标记释放，可再次触发
    h.prisma.memberCardOrder.findMany.mockResolvedValue([]);
    h.service.scheduleBackgroundClose({ storeId: 11 });
    expect(h.prisma.memberCardOrder.findMany).toHaveBeenCalledTimes(2);
  });

  it('关单发现已支付但落账因超限购被拒绝时保持 unpaid，且不发送误导性超时关单告警', async () => {
    const h = buildService();
    h.transactionService.closeOrder.mockResolvedValue('paid');
    h.settlementService.settlePaidOrder.mockRejectedValue(
      new ConflictException(
        clubCardError(
          CLUB_CARD_ERROR_CODE.RULE_PURCHASE_LIMIT_EXCEEDED,
          '超出每人限购数量',
        ),
      ),
    );

    await expect(
      h.service.closeExpiredUnpaidOrders({ storeId: 11, now: new Date() }),
    ).resolves.toBe(0);

    expect(h.prisma.memberCardOrder.updateMany).not.toHaveBeenCalled();
    expect(h.alertService.send).not.toHaveBeenCalled();
  });
});
