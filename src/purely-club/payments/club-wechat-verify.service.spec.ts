// 微信侧主动核对：节流、交易状态、金额与流水号一致性是资金落账的最后一道闸门
import { RedisService } from '../../redis/redis.service';
import { AlertService } from '../../shared/alert/alert.service';
import { ClubPaymentOrderRecordService } from './club-payment-order-record.service';
import { ClubWechatTransactionService } from './club-wechat-transaction.service';
import {
  ClubWechatVerifyService,
  type ClubWechatVerifyParams,
} from './club-wechat-verify.service';

describe('ClubWechatVerifyService', () => {
  const redisService = { setIfAbsent: jest.fn() };
  const alertService = { send: jest.fn().mockResolvedValue(undefined) };
  const transactionService = { queryByOutTradeNo: jest.fn() };
  const paymentOrderRecordService = {
    persistMerchantIdentity: jest.fn().mockResolvedValue('recharge'),
  };

  let service: ClubWechatVerifyService;

  const params: ClubWechatVerifyParams = {
    scope: 'recharge',
    storeId: 11,
    outTradeNo: 'RC202606101231000001A2B',
    expectedAmountFen: 50000,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    redisService.setIfAbsent.mockResolvedValue(true);
    alertService.send.mockResolvedValue(undefined);

    service = new ClubWechatVerifyService(
      redisService as unknown as RedisService,
      alertService as unknown as AlertService,
      transactionService as unknown as ClubWechatTransactionService,
      paymentOrderRecordService as unknown as ClubPaymentOrderRecordService,
    );
  });

  // 节流：前端 500ms 级轮询不能把微信查单接口打爆
  it('节流命中时不回微信查单', async () => {
    redisService.setIfAbsent.mockResolvedValue(false);

    await expect(service.confirmPaidOnWechat(params)).resolves.toBeNull();
    expect(transactionService.queryByOutTradeNo).not.toHaveBeenCalled();
  });

  it('force=true 时跳过节流（管理端人工补单）', async () => {
    redisService.setIfAbsent.mockResolvedValue(false);
    transactionService.queryByOutTradeNo.mockResolvedValue({
      found: true,
      snapshot: {
        tradeState: 'SUCCESS',
        amountFen: 50000,
        transactionId: 'wxTx123',
        paidAtMs: 1773558663000,
      },
    });

    await service.confirmPaidOnWechat({ ...params, force: true });

    expect(redisService.setIfAbsent).not.toHaveBeenCalled();
    expect(transactionService.queryByOutTradeNo).toHaveBeenCalled();
  });

  it('微信侧查不到交易时返回 null', async () => {
    transactionService.queryByOutTradeNo.mockResolvedValue({
      found: false,
      code: 'ORDER_NOT_EXIST',
    });

    await expect(service.confirmPaidOnWechat(params)).resolves.toBeNull();
  });

  it('交易状态非 SUCCESS 时返回 null', async () => {
    transactionService.queryByOutTradeNo.mockResolvedValue({
      found: true,
      snapshot: {
        tradeState: 'NOTPAY',
        amountFen: 50000,
        transactionId: null,
      },
    });

    await expect(service.confirmPaidOnWechat(params)).resolves.toBeNull();
    expect(alertService.send).not.toHaveBeenCalled();
  });

  // 金额不一致宁可留待人工，也绝不按错误金额加余额 / 出券 / 出餐
  it('金额与本地不一致时告警且返回 null', async () => {
    transactionService.queryByOutTradeNo.mockResolvedValue({
      found: true,
      snapshot: {
        tradeState: 'SUCCESS',
        amountFen: 1,
        transactionId: 'wxTx123',
        paidAtMs: 1773558663000,
      },
    });

    await expect(service.confirmPaidOnWechat(params)).resolves.toBeNull();
    expect(alertService.send).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'error',
        suppressKey: `recharge-amount-mismatch:${params.outTradeNo}`,
      }),
    );
  });

  it('已支付但缺少流水号时告警且返回 null', async () => {
    transactionService.queryByOutTradeNo.mockResolvedValue({
      found: true,
      snapshot: {
        tradeState: 'SUCCESS',
        amountFen: 50000,
        transactionId: null,
        paidAtMs: 1773558663000,
      },
    });

    await expect(service.confirmPaidOnWechat(params)).resolves.toBeNull();
    expect(alertService.send).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'error',
        suppressKey: `recharge-missing-transaction:${params.outTradeNo}`,
      }),
    );
  });

  it('金额一致且流水号齐全时返回落账快照', async () => {
    transactionService.queryByOutTradeNo.mockResolvedValue({
      found: true,
      snapshot: {
        tradeState: 'SUCCESS',
        amountFen: 50000,
        transactionId: 'wxTx123',
        paidAtMs: 1773558663000,
      },
    });

    await expect(service.confirmPaidOnWechat(params)).resolves.toEqual({
      amountFen: 50000,
      transactionId: 'wxTx123',
      paidAtMs: 1773558663000,
      spMchId: null,
      subMchId: null,
    });
    expect(alertService.send).not.toHaveBeenCalled();
    // 查单响应没带商户号时交给落库层按「不覆盖已有值」处理
    expect(
      paymentOrderRecordService.persistMerchantIdentity,
    ).toHaveBeenCalledWith(params.outTradeNo, null, null);
  });

  // 回调丢失时的补落账路径：必须把微信侧的收款主体一起落库，否则退款只能靠门店当前配置
  it('查单返回商户号时随落账快照带回，并写回订单记录', async () => {
    transactionService.queryByOutTradeNo.mockResolvedValue({
      found: true,
      snapshot: {
        tradeState: 'SUCCESS',
        amountFen: 50000,
        transactionId: 'wxTx123',
        paidAtMs: 1773558663000,
        spMchId: 'SP0001',
        subMchId: 'SUB0001',
      },
    });

    const verified = await service.confirmPaidOnWechat(params);

    expect(verified).toEqual(
      expect.objectContaining({
        spMchId: 'SP0001',
        subMchId: 'SUB0001',
      }),
    );
    expect(
      paymentOrderRecordService.persistMerchantIdentity,
    ).toHaveBeenCalledWith(params.outTradeNo, 'SP0001', 'SUB0001');
  });

  it('按尝试单号核对时回写基准单号（订单表只认基准号）', async () => {
    transactionService.queryByOutTradeNo.mockResolvedValue({
      found: true,
      snapshot: {
        tradeState: 'SUCCESS',
        amountFen: 50000,
        transactionId: 'wxTx123',
        paidAtMs: 1773558663000,
        spMchId: 'SP0001',
        subMchId: 'SUB0001',
      },
    });

    await service.confirmPaidOnWechat({
      ...params,
      scope: 'card',
      outTradeNo: 'MC202611282018075786C78-P01',
    });

    expect(
      paymentOrderRecordService.persistMerchantIdentity,
    ).toHaveBeenCalledWith('MC202611282018075786C78', 'SP0001', 'SUB0001');
  });

  it('金额不一致时不写商户号（未落账的订单不该留下收款主体）', async () => {
    transactionService.queryByOutTradeNo.mockResolvedValue({
      found: true,
      snapshot: {
        tradeState: 'SUCCESS',
        amountFen: 1,
        transactionId: 'wxTx123',
        paidAtMs: 1773558663000,
        spMchId: 'SP0001',
        subMchId: 'SUB0001',
      },
    });

    await expect(service.confirmPaidOnWechat(params)).resolves.toBeNull();
    expect(
      paymentOrderRecordService.persistMerchantIdentity,
    ).not.toHaveBeenCalled();
  });

  // 微信侧偶发不回金额：以本地应付金额为准，避免落账入参缺失
  it('微信侧未返回金额时用本地应付金额兜底', async () => {
    transactionService.queryByOutTradeNo.mockResolvedValue({
      found: true,
      snapshot: {
        tradeState: 'SUCCESS',
        amountFen: null,
        transactionId: 'wxTx123',
        paidAtMs: null,
      },
    });

    const verified = await service.confirmPaidOnWechat(params);

    expect(verified).toEqual(
      expect.objectContaining({ amountFen: 50000, transactionId: 'wxTx123' }),
    );
    expect(verified?.paidAtMs).toEqual(expect.any(Number));
  });
});
