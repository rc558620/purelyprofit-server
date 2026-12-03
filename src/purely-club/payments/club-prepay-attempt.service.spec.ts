// 取参尝试单号登记：查单只能按 out_trade_no 回源，漏记等于漏账
import { ClubPrepayAttemptService } from './club-prepay-attempt.service';

describe('ClubPrepayAttemptService 尝试单号登记', () => {
  const buildService = (options?: { jsapiError?: Error }) => {
    const order: string[] = [];
    const redisService = {
      setIfAbsent: jest.fn().mockResolvedValue(true),
      del: jest.fn().mockResolvedValue(undefined),
      incr: jest.fn().mockResolvedValue(1),
      sadd: jest.fn((_key: string, _member: string) => {
        order.push('sadd');
        return Promise.resolve();
      }),
      smembers: jest.fn().mockResolvedValue([]),
      setJson: jest.fn().mockResolvedValue(undefined),
    };
    const paymentModeService = {
      isManualConfirmPaidAllowed: jest.fn().mockResolvedValue(false),
    };
    const jsapiService = {
      createJsapiPaymentParams: jest.fn(() => {
        order.push('jsapi');
        return options?.jsapiError
          ? Promise.reject(options.jsapiError)
          : Promise.resolve({
              timeStamp: '1',
              nonceStr: 'n',
              package: 'p',
              signType: 'RSA',
              paySign: 's',
            });
      }),
    };
    const openidService = {
      resolveOpenid: jest.fn().mockResolvedValue('openid-1'),
    };

    const service = new ClubPrepayAttemptService(
      redisService as never,
      paymentModeService as never,
      jsapiService as never,
      openidService as never,
    );
    return { service, redisService, jsapiService, order };
  };

  const params = {
    baseOrderNo: 'SV20261129000001ABCD',
    storeId: 42,
    description: '购买测试商品',
    amountFen: 9900,
    userId: 7,
    buildError: (reason: string) => new Error(reason),
  };

  it('调用微信之前先登记尝试单号（超时也可能已在微信侧建单）', async () => {
    const { service, redisService, order } = buildService();

    await service.createPaymentParams(params);

    expect(redisService.sadd).toHaveBeenCalledWith(
      'club:prepay:attempt-nos:SV20261129000001ABCD',
      'SV20261129000001ABCD-P01',
      expect.any(Number),
    );
    expect(order).toEqual(['sadd', 'jsapi']);
  });

  it('远程下单失败也保留尝试单号：用户可能仍完成了支付', async () => {
    const { service, redisService } = buildService({
      jsapiError: new Error('wechat timeout'),
    });

    await expect(service.createPaymentParams(params)).rejects.toThrow(
      'wechat timeout',
    );
    expect(redisService.sadd).toHaveBeenCalledTimes(1);
  });

  it('登记失败不阻断取参（回调仍能反解基准单号）', async () => {
    const { service, redisService } = buildService();
    redisService.sadd.mockRejectedValueOnce(new Error('redis down'));

    await expect(service.createPaymentParams(params)).resolves.toMatchObject({
      merchantPaymentNo: 'SV20261129000001ABCD-P01',
    });
  });

  it('列出的尝试单号按尝试先后倒序（新的在前）', async () => {
    const { service, redisService } = buildService();
    redisService.smembers.mockResolvedValue([
      'SV20261129000001ABCD-P01',
      'SV20261129000001ABCD-P03',
      'SV20261129000001ABCD-P02',
    ]);

    await expect(
      service.listAttemptOrderNos('SV20261129000001ABCD'),
    ).resolves.toEqual([
      'SV20261129000001ABCD-P03',
      'SV20261129000001ABCD-P02',
      'SV20261129000001ABCD-P01',
    ]);
  });

  it('读取集合失败降级为空数组，不把查单链路打挂', async () => {
    const { service, redisService } = buildService();
    redisService.smembers.mockRejectedValueOnce(new Error('redis down'));

    await expect(
      service.listAttemptOrderNos('SV20261129000001ABCD'),
    ).resolves.toEqual([]);
  });
});
