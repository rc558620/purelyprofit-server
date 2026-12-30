// 自助订单核对与幂等回归测试：多条微信尝试找回旧已付交易、幂等键异参拒绝回放
import { ConflictException } from '@nestjs/common';
import { ClubSelfOrderingWechatVerifyService } from './club-self-ordering-wechat-verify.service';
import { ClubSelfOrderingIdempotencyService } from './club-self-ordering-order.idempotency.service';
import { hashSelfOrderCreateRequest } from './club-self-ordering.utils';

describe('自助订单核对与幂等回归（精简后）', () => {
  it('B2 最新微信尝试未付、较早微信尝试已付时，主动核对仍能找回已付交易补入账', async () => {
    const attempts = [
      { merchantPaymentNo: 'SF100-NEW', amountFen: 1600, status: 'created' },
      { merchantPaymentNo: 'SF100-OLD', amountFen: 1600, status: 'created' },
    ];
    const state = { paymentStatus: 'unpaid' };
    const prisma = {
      selfOrder: {
        findFirst: jest.fn(() =>
          Promise.resolve({
            id: 1,
            storeId: 1,
            paymentStatus: state.paymentStatus,
          }),
        ),
      },
      selfOrderPaymentAttempt: {
        findFirst: jest.fn().mockResolvedValue(attempts[0]),
        findMany: jest.fn().mockResolvedValue(attempts),
      },
    };
    const wechatVerify = {
      confirmPaidOnWechat: jest.fn(({ outTradeNo }: { outTradeNo: string }) =>
        Promise.resolve(
          outTradeNo === 'SF100-OLD'
            ? { amountFen: 1600, transactionId: 'wx-old-paid' }
            : null,
        ),
      ),
    };
    const paymentService = {
      confirmOrderPaidByCallback: jest.fn(() => {
        state.paymentStatus = 'paid';
        return Promise.resolve({ status: 'paid' });
      }),
    };
    const verifier = new ClubSelfOrderingWechatVerifyService(
      prisma as never,
      wechatVerify as never,
      paymentService as never,
    );

    const settled = await verifier.verifyAndSettle(100, 1);

    expect(settled).toBe(true);
    expect(paymentService.confirmOrderPaidByCallback).toHaveBeenCalledWith(
      'SF100-OLD',
      expect.objectContaining({ transactionId: 'wx-old-paid' }),
    );
  });

  it('B2b 最新一条微信查单网络抖动报错时，继续核对下一条已支付交易而不是整体放弃', async () => {
    const attempts = [
      { merchantPaymentNo: 'SF100-FLAKY', amountFen: 1600 },
      { merchantPaymentNo: 'SF100-PAID', amountFen: 1600 },
    ];
    const state = { paymentStatus: 'unpaid' };
    const prisma = {
      selfOrder: {
        findFirst: jest.fn(() =>
          Promise.resolve({
            id: 1,
            storeId: 1,
            paymentStatus: state.paymentStatus,
          }),
        ),
      },
      selfOrderPaymentAttempt: {
        findMany: jest.fn().mockResolvedValue(attempts),
      },
    };
    const wechatVerify = {
      confirmPaidOnWechat: jest.fn(({ outTradeNo }: { outTradeNo: string }) => {
        if (outTradeNo === 'SF100-FLAKY') {
          return Promise.reject(new Error('网络超时'));
        }
        return Promise.resolve({ amountFen: 1600, transactionId: 'tx-paid' });
      }),
    };
    const paymentService = {
      confirmOrderPaidByCallback: jest.fn(() => {
        state.paymentStatus = 'paid';
        return Promise.resolve({ status: 'paid' });
      }),
    };
    const verifier = new ClubSelfOrderingWechatVerifyService(
      prisma as never,
      wechatVerify as never,
      paymentService as never,
    );

    await expect(verifier.verifyAndSettle(100, 1)).resolves.toBe(true);
    expect(paymentService.confirmOrderPaidByCallback).toHaveBeenCalledTimes(1);
    expect(paymentService.confirmOrderPaidByCallback).toHaveBeenCalledWith(
      'SF100-PAID',
      expect.anything(),
    );
  });

  it('B4 相同 Idempotency-Key 携带不同请求指纹回放时抛 409；相同指纹正常回放', async () => {
    const prisma = {
      idempotencyRecord: {
        findUnique: jest.fn().mockResolvedValue({
          status: 'succeeded',
          requestHash: 'hash-A',
          responseSnapshot: { id: 9, orderNo: 'SF-OLD' },
        }),
      },
    };
    const idem = new ClubSelfOrderingIdempotencyService(prisma as never);

    await expect(
      idem.replayExistingOrder(100, 'same-key-123456', 'hash-B'),
    ).rejects.toBeInstanceOf(ConflictException);
    await expect(
      idem.replayExistingOrder(100, 'same-key-123456', 'hash-A'),
    ).resolves.toEqual({ id: 9, orderNo: 'SF-OLD' });
  });

  it('B4b 规范化请求指纹：仅行顺序不同指纹一致，商品/规格/数量不同指纹不同', () => {
    const h1 = hashSelfOrderCreateRequest({
      sessionId: 42,
      items: [
        { productId: '101', quantity: 2 },
        { productId: '102', quantity: 1, specOptionIds: [9, 5] },
      ],
      remark: '  少冰  ',
    });
    const sameReordered = hashSelfOrderCreateRequest({
      sessionId: 42,
      items: [
        { productId: '102', quantity: 1, specOptionIds: [5, 9, 5] },
        { productId: '101', quantity: 1 },
        { productId: '101', quantity: 1 },
      ],
      remark: '少冰',
    });
    const diffQty = hashSelfOrderCreateRequest({
      sessionId: 42,
      items: [
        { productId: '101', quantity: 3 },
        { productId: '102', quantity: 1, specOptionIds: [5, 9] },
      ],
    });
    expect(h1).toBe(sameReordered);
    expect(h1).not.toBe(diffQty);
  });
});
