// 微信已扣款落账库存失败的回归测试：确定性库存失败转待人工退款、瞬时异常重试、补账结果不谎报
import { BadRequestException, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import type { AuthenticatedUser } from '../../purely-profit/auth/strategies/jwt.strategy';
import { applyInventoryDeductionsInTransaction } from '../../purely-profit/goods/inventory/inventory-stock.write';
import { ClubWechatVerifyService } from '../payments/club-wechat-verify.service';
import { debitCustomerBalance } from '../payments/club-balance-settlement.utils';
import { ClubSelfOrderingPaymentReconcileService } from './club-self-ordering-payment-reconcile.service';
import { ClubSelfOrderingPaymentService } from './club-self-ordering-payment.service';
import { ClubSelfOrderingWechatVerifyService } from './club-self-ordering-wechat-verify.service';
import {
  STOCK_REFUND_CALLBACK_PARAMS as callbackParams,
  STOCK_REFUND_MERCHANT_NO as merchantPaymentNo,
  buildStockRefundHarness as createHarness,
} from './club-self-ordering-payment-stock-refund.fixture';

jest.mock('../payments/club-balance-settlement.utils', () => ({
  debitCustomerBalance: jest.fn(),
}));
jest.mock('../../purely-profit/goods/inventory/inventory-stock.write', () => ({
  applyInventoryDeductionsInTransaction: jest.fn(),
}));

const deductMock = applyInventoryDeductionsInTransaction as jest.Mock;
const debitMock = debitCustomerBalance as jest.Mock;
const user = { id: 100 } as unknown as AuthenticatedUser;

describe('自助下单微信已扣款库存失败补偿回归', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    deductMock.mockResolvedValue(undefined);
    debitMock.mockResolvedValue(undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('① 微信回调库存不足：落账回滚订单仍 unpaid，独立事务记 attempt succeeded + 待退款原因并正常返回', async () => {
    const h = await createHarness();
    const errorSpy = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    deductMock.mockRejectedValueOnce(
      new BadRequestException('商品【可口可乐】可用库存不足（可用 0）'),
    );

    const result = await h.service.confirmOrderPaidByCallback(
      merchantPaymentNo,
      callbackParams,
    );

    expect(result).toEqual({
      orderNo: 'SF100',
      orderType: 'self_ordering',
      status: 'paid',
    });
    expect(h.db.order.paymentStatus).toBe('unpaid');
    expect(h.db.order.version).toBe(0);
    expect(h.db.sessionItems).toHaveLength(0);
    expect(h.db.attempt.status).toBe('succeeded');
    expect(h.db.attempt.transactionId).toBe('wx-tx-stock-001');
    expect(h.db.attempt.failureReason).toContain('待人工退款');
    expect(h.db.attempt.failureReason).toContain('库存');
    // 原落账事务回滚后另起 1 个独立事务提交退款标记
    expect(h.prisma.$transaction).toHaveBeenCalledTimes(2);
    expect(h.notifier.broadcastOrderPaid).not.toHaveBeenCalled();
    expect(h.livePreview.publishForSession).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringMatching(/SF100.*SF100-ABCD.*wx-tx-stock-001.*原因=/),
    );
  });

  it('①b 商品软删/不存在（普通 Error 不存在或无权访问）同样转待人工退款', async () => {
    const h = await createHarness();
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    deductMock.mockRejectedValueOnce(
      new Error('商品【可口可乐】不存在或无权访问'),
    );

    await h.service.confirmOrderPaidByCallback(
      merchantPaymentNo,
      callbackParams,
    );

    expect(h.db.order.paymentStatus).toBe('unpaid');
    expect(h.db.attempt.status).toBe('succeeded');
    expect(h.db.attempt.transactionId).toBe('wx-tx-stock-001');
    expect(h.db.attempt.failureReason).toContain('退款');
  });

  it('② 瞬时异常 Connection terminated 继续向上抛，attempt 不标成功且不进入补偿事务', async () => {
    const h = await createHarness();
    deductMock.mockRejectedValueOnce(new Error('Connection terminated'));

    await expect(
      h.service.confirmOrderPaidByCallback(merchantPaymentNo, callbackParams),
    ).rejects.toThrow('Connection terminated');

    expect(h.prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(h.db.attempt.status).toBe('created');
    expect(h.db.attempt.failureReason).toBeNull();
    expect(h.db.order.paymentStatus).toBe('unpaid');
  });

  it('②b Prisma 死锁 P2034 继续向上抛，attempt 不标成功', async () => {
    const h = await createHarness();
    const deadlock = new Prisma.PrismaClientKnownRequestError('Deadlock', {
      code: 'P2034',
      clientVersion: Prisma.prismaVersion.client,
    });
    deductMock.mockRejectedValueOnce(deadlock);

    await expect(
      h.service.confirmOrderPaidByCallback(merchantPaymentNo, callbackParams),
    ).rejects.toBe(deadlock);

    expect(h.prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(h.db.attempt.status).toBe('created');
    expect(h.db.attempt.failureReason).toBeNull();
  });

  it('③ 余额支付库存不足：扣款与落账同事务回滚，不标记支付尝试成功', async () => {
    const h = await createHarness();
    deductMock.mockRejectedValueOnce(
      new BadRequestException('商品【可口可乐】库存不足'),
    );

    await expect(
      h.service.createBalancePayment(user, 1),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(debitMock).toHaveBeenCalledTimes(1);
    expect(h.db.order.paymentStatus).toBe('unpaid');
    expect(h.db.attempt.status).toBe('created');
    expect(h.db.attempt.failureReason).toBeNull();
  });

  it('④ verifyAndSettle / reconcile 在补记待退款但订单未置 paid 时不谎报已补落账', async () => {
    const h = await createHarness();
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    deductMock.mockRejectedValueOnce(
      new BadRequestException('商品【可口可乐】库存不足'),
    );
    const wechatVerify = {
      confirmPaidOnWechat: jest.fn().mockResolvedValue({
        amountFen: 1600,
        transactionId: 'wx-tx-stock-001',
        paidAtMs: 1,
      }),
    };
    const verifier = new ClubSelfOrderingWechatVerifyService(
      h.rawPrisma as unknown as PrismaService,
      wechatVerify as unknown as ClubWechatVerifyService,
      h.service,
    );
    const reconcileLogSpy = jest
      .spyOn(Logger.prototype, 'log')
      .mockImplementation(() => undefined);
    const reconcile = new ClubSelfOrderingPaymentReconcileService(
      h.rawPrisma as unknown as PrismaService,
      { get: () => undefined } as unknown as ConfigService,
      {
        setIfAbsent: jest.fn().mockResolvedValue(true),
      } as unknown as RedisService,
      verifier,
    );

    const summary = await reconcile.reconcile();

    expect(h.db.attempt.status).toBe('succeeded');
    expect(h.db.attempt.failureReason).toContain('待人工退款');
    expect(h.db.order.paymentStatus).toBe('unpaid');
    expect(summary.settled).toBe(0);
    expect(
      reconcileLogSpy.mock.calls.some(([msg]) =>
        String(msg).includes('已补落账'),
      ),
    ).toBe(false);
  });

  it('④b verifyAndSettle 在回调正常返回但库中仍 unpaid 时返回 false，确认 paid 后才返回 true', async () => {
    const state = { paymentStatus: 'unpaid' };
    const prisma = {
      selfOrder: {
        findFirst: jest.fn().mockImplementation(() =>
          Promise.resolve({
            id: 1,
            storeId: 1,
            paymentStatus: state.paymentStatus,
          }),
        ),
      },
      selfOrderPaymentAttempt: {
        findMany: jest
          .fn()
          .mockResolvedValue([{ merchantPaymentNo, amountFen: 1600 }]),
      },
    };
    const wechatVerify = {
      confirmPaidOnWechat: jest.fn().mockResolvedValue({
        amountFen: 1600,
        transactionId: 'wx-tx-1',
        paidAtMs: 1,
      }),
    };
    const paymentService = {
      confirmOrderPaidByCallback: jest.fn().mockResolvedValue({
        orderNo: 'SF100',
        orderType: 'self_ordering',
        status: 'paid',
      }),
    };
    const verifier = new ClubSelfOrderingWechatVerifyService(
      prisma as unknown as PrismaService,
      wechatVerify as unknown as ClubWechatVerifyService,
      paymentService as unknown as ClubSelfOrderingPaymentService,
    );

    // 回调被补偿为「待人工退款」正常返回，但 selfOrder 仍 unpaid：不得返回 true
    await expect(verifier.verifyAndSettle(100, 1)).resolves.toBe(false);

    // 真实落账后库中 paymentStatus=paid：返回 true
    paymentService.confirmOrderPaidByCallback.mockImplementationOnce(() => {
      state.paymentStatus = 'paid';
      return Promise.resolve({
        orderNo: 'SF100',
        orderType: 'self_ordering',
        status: 'paid',
      });
    });
    await expect(verifier.verifyAndSettle(100, 1)).resolves.toBe(true);
  });
});
