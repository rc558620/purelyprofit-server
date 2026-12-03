// 服务订单微信侧核对：必须按「尝试单号 + 基准单号」逐笔回源，否则漏掉真正付款的那一笔
import { ClubOrderWechatVerifyService } from './club-order-wechat-verify.service';

describe('ClubOrderWechatVerifyService', () => {
  const buildService = (options?: {
    status?: string;
    attempts?: string[];
    paidAt?: string;
    callRecord?: string[];
  }) => {
    const baseOrderNo = 'SV20261129000001ABCD';
    const draft = {
      orderNo: baseOrderNo,
      storeId: 42,
      amountFen: 9900,
      status: options?.status ?? 'pending',
    };
    const callRecord = options?.callRecord ?? [];
    const queryService = {
      getServiceDraft: jest.fn().mockResolvedValue(draft),
    };
    const paymentService = {
      confirmOrderPaidByCallback: jest.fn().mockResolvedValue({}),
    };
    const paidOutTradeNo = options?.paidAt;
    const wechatVerifyService = {
      confirmPaidOnWechat: jest.fn((params: { outTradeNo: string }) => {
        callRecord.push(params.outTradeNo);
        return Promise.resolve(
          params.outTradeNo === paidOutTradeNo
            ? {
                amountFen: 9900,
                transactionId: `WX-${params.outTradeNo}`,
                paidAtMs: Date.parse('2026-11-29T10:00:00.000Z'),
              }
            : null,
        );
      }),
    };
    const prepayAttemptService = {
      listAttemptOrderNos: jest.fn().mockResolvedValue(options?.attempts ?? []),
    };

    const service = new ClubOrderWechatVerifyService(
      queryService as never,
      paymentService as never,
      wechatVerifyService as never,
      prepayAttemptService as never,
    );
    return {
      service,
      baseOrderNo,
      callRecord,
      queryService,
      paymentService,
      wechatVerifyService,
      prepayAttemptService,
    };
  };

  it('用户实际付款的是带尝试后缀的单号时，逐笔回源后补落账', async () => {
    const ctx = buildService({
      attempts: ['SV20261129000001ABCD-P02', 'SV20261129000001ABCD-P01'],
      paidAt: 'SV20261129000001ABCD-P01',
    });

    await expect(ctx.service.verifyAndSettle({} as never, '1')).resolves.toBe(
      true,
    );

    // 新的尝试优先，基准单号兜底
    expect(ctx.callRecord).toEqual([
      'SV20261129000001ABCD-P02',
      'SV20261129000001ABCD-P01',
    ]);
    // 落账永远用基准订单号（草稿 / 库存 / 商户号都以它为准）
    expect(ctx.paymentService.confirmOrderPaidByCallback).toHaveBeenCalledWith(
      ctx.baseOrderNo,
      expect.objectContaining({ transactionId: 'WX-SV20261129000001ABCD-P01' }),
    );
  });

  it('所有尝试单号都未支付时返回 false，不触发落账', async () => {
    const ctx = buildService({
      attempts: ['SV20261129000001ABCD-P01'],
    });

    await expect(ctx.service.verifyAndSettle({} as never, '1')).resolves.toBe(
      false,
    );
    expect(
      ctx.paymentService.confirmOrderPaidByCallback,
    ).not.toHaveBeenCalled();
  });

  it('没有尝试单号记录时只查基准单号（历史订单与集合被淘汰的兜底）', async () => {
    const ctx = buildService({ paidAt: 'SV20261129000001ABCD' });

    await expect(ctx.service.verifyAndSettle({} as never, '1')).resolves.toBe(
      true,
    );
    expect(ctx.callRecord).toEqual(['SV20261129000001ABCD']);
  });

  it('尝试单号很多时只取最近 4 笔 + 基准单号，避免打爆微信查单接口', async () => {
    const attempts = Array.from(
      { length: 8 },
      (_, index) => `SV20261129000001ABCD-P0${8 - index}`,
    );
    const ctx = buildService({ attempts });

    await ctx.service.verifyAndSettle({} as never, '1');

    expect(ctx.callRecord).toHaveLength(5);
    expect(ctx.callRecord.slice(0, 4)).toEqual(attempts.slice(0, 4));
    expect(ctx.callRecord[4]).toBe(ctx.baseOrderNo);
  });

  it('订单已过期但微信侧确实收到钱时仍要补落账', async () => {
    // 过期按「读草稿的时刻」判定：截止前付款、回调晚到时草稿已经 expired，
    // 不核对就只剩「钱收了、订单永远待支付」
    const ctx = buildService({
      status: 'expired',
      attempts: ['SV20261129000001ABCD-P01'],
      paidAt: 'SV20261129000001ABCD-P01',
    });

    await expect(ctx.service.verifyAndSettle({} as never, '1')).resolves.toBe(
      true,
    );
    expect(ctx.paymentService.confirmOrderPaidByCallback).toHaveBeenCalledWith(
      ctx.baseOrderNo,
      expect.objectContaining({ transactionId: 'WX-SV20261129000001ABCD-P01' }),
    );
  });

  it('订单已不是待支付时不做任何回源', async () => {
    const ctx = buildService({ status: 'paid' });

    await expect(ctx.service.verifyAndSettle({} as never, '1')).resolves.toBe(
      false,
    );
    expect(ctx.wechatVerifyService.confirmPaidOnWechat).not.toHaveBeenCalled();
  });
});
