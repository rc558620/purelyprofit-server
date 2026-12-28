// 购卡订单跨 TTL 主动核对与安全惰性关单编排测试（#1 / #2）
import { ConflictException } from '@nestjs/common';
import type { AuthenticatedUser } from '../../purely-profit/auth/strategies/jwt.strategy';
import type { ClubCurrentContext } from '../stores/club-stores.types';
import { CLUB_CARD_ERROR_CODE, clubCardError } from './club-cards.errors';
import { ClubCardOrderService } from './club-card-order.service';

const currentContext: ClubCurrentContext = {
  user: {
    id: 201,
    accountScope: 'purely_club',
  } as unknown as AuthenticatedUser,
  store: {
    id: 11,
    name: '望京旗舰店',
  },
} as unknown as ClubCurrentContext;

const BASE_ORDER = {
  id: 900,
  orderNo: 'MC202611020001',
  storeId: 11,
  planId: 7,
  planNameSnapshot: '十次卡',
  kind: 'times',
  quantity: 1,
  amount: 19900,
  paymentChannel: 'wechat',
  status: 'unpaid',
  createdAt: new Date('2026-11-02T02:00:00.000Z'),
  expiresAt: new Date(Date.now() + 60_000),
  paidAt: null,
  prepayAttemptNos: ['MC202611020001-P03'],
};

const buildOrder = (status: 'unpaid' | 'closed') => ({
  ...BASE_ORDER,
  status,
});

const buildStatusHarness = (initialStatus: 'unpaid' | 'closed') => {
  const initialOrder = buildOrder(initialStatus);
  const paidOrder = { ...initialOrder, status: 'paid' };
  const readerService = {
    findOwnedOrder: jest.fn().mockResolvedValue(initialOrder),
    reloadOrder: jest.fn().mockResolvedValue(paidOrder),
    findFirstCardId: jest.fn().mockResolvedValue('501'),
    findCardAggregate: jest
      .fn()
      .mockResolvedValue({ cardCount: 1, voidedCardCount: 0 }),
  };
  const attemptNoService = {
    listAllAttemptOrderNos: jest
      .fn()
      .mockResolvedValue([`${BASE_ORDER.orderNo}-P03`]),
    reserveAttemptNo: jest.fn().mockResolvedValue(`${BASE_ORDER.orderNo}-P04`),
  };
  const expirationService = {
    closeExpiredUnpaidOrders: jest.fn().mockResolvedValue(0),
  };
  const settlementService = {
    settlePaidOrder: jest.fn().mockResolvedValue({}),
  };
  const wechatVerifyService = {
    confirmPaidOnWechat: jest.fn().mockResolvedValue(null),
    acquireOrderVerifySlot: jest.fn().mockResolvedValue(true),
  };
  const prepayAttemptService = {
    createPaymentParams: jest
      .fn()
      .mockImplementation(
        async (input: { allocateAttemptNo?: () => Promise<string> }) => ({
          merchantPaymentNo: input.allocateAttemptNo
            ? await input.allocateAttemptNo()
            : null,
          paymentParams: null,
          testMode: false,
        }),
      ),
  };
  const service = new ClubCardOrderService(
    {} as never,
    readerService as never,
    { isManualConfirmPaidAllowed: jest.fn() } as never,
    settlementService as never,
    wechatVerifyService as never,
    prepayAttemptService as never,
    attemptNoService as never,
    expirationService as never,
  );
  return {
    service,
    readerService,
    attemptNoService,
    expirationService,
    settlementService,
    wechatVerifyService,
    prepayAttemptService,
  };
};

describe('ClubCardOrderService - 跨 TTL 核对与安全关单', () => {
  it('Redis 尝试集合为空时 verify 仍按库内 -P03 核对并补落账，不回查未下单的基准号', async () => {
    const h = buildStatusHarness('unpaid');
    const verified = { transactionId: 'tx-1', paidAtMs: Date.now() };
    h.wechatVerifyService.confirmPaidOnWechat.mockResolvedValue(verified);

    const result = await h.service.getOrderStatus(currentContext, '900', {
      verify: true,
    });

    expect(h.wechatVerifyService.confirmPaidOnWechat).toHaveBeenCalledTimes(1);
    expect(h.wechatVerifyService.confirmPaidOnWechat).toHaveBeenCalledWith(
      expect.objectContaining({ outTradeNo: `${BASE_ORDER.orderNo}-P03` }),
    );
    expect(h.settlementService.settlePaidOrder).toHaveBeenCalledWith(
      900,
      19900,
      verified,
    );
    expect(result.status).toBe('paid');
  });

  it('本地 closed 但 verify=true 时仍回源微信核对，支持历史关单恢复落账', async () => {
    const h = buildStatusHarness('closed');
    h.wechatVerifyService.confirmPaidOnWechat.mockResolvedValue({
      transactionId: 'tx-late',
      paidAtMs: Date.now(),
    });

    await h.service.getOrderStatus(currentContext, '900', { verify: true });

    expect(h.settlementService.settlePaidOrder).toHaveBeenCalledTimes(1);
  });

  it('未支付且超过支付窗口+宽限期的订单通过 expirationService 安全关单，成功关闭后重读状态', async () => {
    const h = buildStatusHarness('unpaid');
    h.readerService.findOwnedOrder.mockResolvedValue({
      ...buildOrder('unpaid'),
      expiresAt: new Date(Date.now() - 40 * 60_000),
    });
    h.expirationService.closeExpiredUnpaidOrders.mockResolvedValue(1);
    h.readerService.reloadOrder.mockResolvedValue(buildOrder('closed'));

    const result = await h.service.getOrderStatus(currentContext, '900');

    expect(h.expirationService.closeExpiredUnpaidOrders).toHaveBeenCalledWith({
      orderId: 900,
      now: expect.any(Date),
    });
    expect(result.status).toBe('expired');
  });

  it('未超过支付窗口+宽限期的未支付订单不触发关单扫描，直接返回本地状态', async () => {
    const h = buildStatusHarness('unpaid');

    const result = await h.service.getOrderStatus(currentContext, '900');

    expect(h.expirationService.closeExpiredUnpaidOrders).not.toHaveBeenCalled();
    expect(result.status).toBe('pending');
  });

  it('超出宽限期的关单抛异常时降级返回本地状态，不让查单接口抛错', async () => {
    const h = buildStatusHarness('unpaid');
    h.readerService.findOwnedOrder.mockResolvedValue({
      ...buildOrder('unpaid'),
      expiresAt: new Date(Date.now() - 40 * 60_000),
    });
    h.expirationService.closeExpiredUnpaidOrders.mockRejectedValue(
      new Error('prepay_attempt_nos column missing'),
    );

    const result = await h.service.getOrderStatus(currentContext, '900');

    expect(result.status).toBe('pending');
  });

  it('按基准订单整单节流命中时跳过整轮微信核对，不重复打微信查单接口', async () => {
    const h = buildStatusHarness('unpaid');
    h.wechatVerifyService.acquireOrderVerifySlot.mockResolvedValue(false);

    await h.service.getOrderStatus(currentContext, '900', { verify: true });

    expect(h.wechatVerifyService.acquireOrderVerifySlot).toHaveBeenCalledWith(
      'card',
      BASE_ORDER.orderNo,
    );
    expect(h.wechatVerifyService.confirmPaidOnWechat).not.toHaveBeenCalled();
  });

  it('单个候选查微信抛错不影响其它候选继续核对并命中已支付单', async () => {
    const h = buildStatusHarness('unpaid');
    h.attemptNoService.listAllAttemptOrderNos.mockResolvedValue([
      `${BASE_ORDER.orderNo}-P02`,
      `${BASE_ORDER.orderNo}-P01`,
    ]);
    const verified = { transactionId: 'tx-p01', paidAtMs: Date.now() };
    h.wechatVerifyService.confirmPaidOnWechat.mockImplementation(
      ({ outTradeNo }: { outTradeNo: string }) => {
        if (outTradeNo.endsWith('-P02')) {
          return Promise.reject(new Error('wechat http timeout'));
        }
        return Promise.resolve(outTradeNo.endsWith('-P01') ? verified : null);
      },
    );

    const result = await h.service.getOrderStatus(currentContext, '900', {
      verify: true,
    });

    expect(h.settlementService.settlePaidOrder).toHaveBeenCalledWith(
      900,
      19900,
      verified,
    );
    expect(result.status).toBe('paid');
  });

  it('取参通过 allocateAttemptNo 调用持久化台账分配器', async () => {
    const h = buildStatusHarness('unpaid');

    const result = await h.service.createOrderPaymentParams(
      currentContext,
      '900',
      'openid-1',
    );

    expect(h.attemptNoService.reserveAttemptNo).toHaveBeenCalledTimes(1);
    expect(result.merchantPaymentNo).toBe(`${BASE_ORDER.orderNo}-P04`);
    expect(result.orderNo).toBe(BASE_ORDER.orderNo);
    expect(h.prepayAttemptService.createPaymentParams).toHaveBeenCalledWith(
      expect.objectContaining({ timeExpire: expect.any(Date) }),
    );
  });

  it('verify 不截断为最近 4 个尝试：第 6 笔早期单号已支付也能核对补落账', async () => {
    const h = buildStatusHarness('unpaid');
    h.attemptNoService.listAllAttemptOrderNos.mockResolvedValue(
      ['-P06', '-P05', '-P04', '-P03', '-P02', '-P01'].map(
        (suffix) => `${BASE_ORDER.orderNo}${suffix}`,
      ),
    );
    const verified = { transactionId: 'tx-old-1', paidAtMs: Date.now() };
    h.wechatVerifyService.confirmPaidOnWechat.mockImplementation(
      ({ outTradeNo }: { outTradeNo: string }) =>
        Promise.resolve(outTradeNo.endsWith('-P01') ? verified : null),
    );

    const result = await h.service.getOrderStatus(currentContext, '900', {
      verify: true,
    });

    expect(h.wechatVerifyService.confirmPaidOnWechat).toHaveBeenCalledTimes(6);
    expect(h.settlementService.settlePaidOrder).toHaveBeenCalledWith(
      900,
      19900,
      verified,
    );
    expect(result.status).toBe('paid');
  });

  it('verify 落账因超限拒绝时不打断前端轮询，也不继续走惰性关单', async () => {
    const h = buildStatusHarness('unpaid');
    h.wechatVerifyService.confirmPaidOnWechat.mockResolvedValue({
      transactionId: 'tx-over-limit',
      paidAtMs: Date.now(),
    });
    h.settlementService.settlePaidOrder.mockRejectedValue(
      new ConflictException(
        clubCardError(
          CLUB_CARD_ERROR_CODE.RULE_PURCHASE_LIMIT_EXCEEDED,
          '该卡每人限购 1 张',
        ),
      ),
    );

    const result = await h.service.getOrderStatus(currentContext, '900', {
      verify: true,
    });

    expect(result.status).toBe('pending');
    expect(h.expirationService.closeExpiredUnpaidOrders).not.toHaveBeenCalled();
  });
});
