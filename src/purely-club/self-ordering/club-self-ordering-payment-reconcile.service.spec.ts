import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { ClubSelfOrderingWechatVerifyService } from './club-self-ordering-wechat-verify.service';
import { ClubSelfOrderingPaymentReconcileService } from './club-self-ordering-payment-reconcile.service';

/**
 * 自助下单未支付订单补偿。
 *
 * 背景缺陷：微信回调不可达时，订单只能等顾客点「返回商家」触发 C 端查单才落账，
 * 表现为「支付成功但商家端一直收不到加单通知」，空间会话账单也少算金额。
 */
describe('ClubSelfOrderingPaymentReconcileService', () => {
  const prisma = {
    selfOrder: { findMany: jest.fn() },
  };
  const configService = { get: jest.fn() };
  const redisService = { setIfAbsent: jest.fn() };
  const wechatVerifyService = { verifyAndSettle: jest.fn() };

  const service = new ClubSelfOrderingPaymentReconcileService(
    prisma as unknown as PrismaService,
    configService as unknown as ConfigService,
    redisService as unknown as RedisService,
    wechatVerifyService as unknown as ClubSelfOrderingWechatVerifyService,
  );

  beforeEach(() => {
    jest.clearAllMocks();
    configService.get.mockReturnValue(undefined);
    redisService.setIfAbsent.mockResolvedValue(true);
  });

  it('只扫描窗口内仍有在途微信支付尝试的未支付订单', async () => {
    prisma.selfOrder.findMany.mockResolvedValue([]);

    await service.reconcile();

    const where = prisma.selfOrder.findMany.mock.calls[0][0].where;
    expect(where).toEqual(
      expect.objectContaining({
        status: 'pending_payment',
        paymentStatus: 'unpaid',
        deletedAt: null,
        paymentAttempts: {
          some: {
            paymentChannel: 'wechat_jsapi',
            status: { in: ['pending', 'paying', 'created'] },
          },
        },
      }),
    );
    expect(where.createdAt.gte).toBeInstanceOf(Date);
    expect(where.createdAt.lt).toBeInstanceOf(Date);
  });

  it('微信侧已支付：补落账（落账链路会广播商家端加单通知）', async () => {
    prisma.selfOrder.findMany.mockResolvedValue([{ id: 501, clubUserId: 9 }]);
    wechatVerifyService.verifyAndSettle.mockResolvedValue(true);

    const summary = await service.reconcile();

    expect(wechatVerifyService.verifyAndSettle).toHaveBeenCalledWith(9, 501);
    expect(summary).toEqual(
      expect.objectContaining({ scanned: 1, settled: 1, unsettled: 0 }),
    );
  });

  it('微信侧仍未支付：只计数，不改订单', async () => {
    prisma.selfOrder.findMany.mockResolvedValue([{ id: 502, clubUserId: 9 }]);
    wechatVerifyService.verifyAndSettle.mockResolvedValue(false);

    const summary = await service.reconcile();

    expect(summary).toEqual(
      expect.objectContaining({ settled: 0, unsettled: 1, failed: 0 }),
    );
  });

  it('同订单命中查单节流：本轮跳过，不请求微信', async () => {
    prisma.selfOrder.findMany.mockResolvedValue([{ id: 503, clubUserId: 9 }]);
    redisService.setIfAbsent.mockResolvedValue(false);

    const summary = await service.reconcile();

    expect(redisService.setIfAbsent).toHaveBeenCalledWith(
      'club:self-order-payment-reconcile:503',
      expect.any(String),
      20,
    );
    expect(wechatVerifyService.verifyAndSettle).not.toHaveBeenCalled();
    expect(summary.throttled).toBe(1);
  });

  it('单笔核对失败不影响其它订单落账', async () => {
    prisma.selfOrder.findMany.mockResolvedValue([
      { id: 504, clubUserId: 9 },
      { id: 505, clubUserId: 9 },
    ]);
    wechatVerifyService.verifyAndSettle
      .mockRejectedValueOnce(new Error('商户配置缺失'))
      .mockResolvedValueOnce(true);

    const summary = await service.reconcile();

    expect(summary).toEqual(
      expect.objectContaining({ scanned: 2, failed: 1, settled: 1 }),
    );
  });

  it('Redis 节流抛错（连接关闭）：切进程内节流继续补账，不跳过也不抛出', async () => {
    prisma.selfOrder.findMany.mockResolvedValue([{ id: 506, clubUserId: 9 }]);
    redisService.setIfAbsent.mockRejectedValue(
      new Error('Connection is closed.'),
    );
    wechatVerifyService.verifyAndSettle.mockResolvedValue(true);

    const summary = await service.reconcile();

    // 节流是优化不是正确性依赖：Redis 挂了也必须继续查单补账
    expect(wechatVerifyService.verifyAndSettle).toHaveBeenCalledWith(9, 506);
    expect(summary).toEqual(
      expect.objectContaining({ scanned: 1, settled: 1, throttled: 0 }),
    );
  });

  it('Redis 不可用时由进程内节流拦住重复查单', async () => {
    prisma.selfOrder.findMany.mockResolvedValue([{ id: 507, clubUserId: 9 }]);
    redisService.setIfAbsent.mockRejectedValue(
      new Error('Connection is closed.'),
    );
    wechatVerifyService.verifyAndSettle.mockResolvedValue(false);

    await service.reconcile();
    const second = await service.reconcile();

    expect(wechatVerifyService.verifyAndSettle).toHaveBeenCalledTimes(1);
    expect(second.throttled).toBe(1);
  });

  it('配置可覆盖批次/窗口/最小等待时间', async () => {
    prisma.selfOrder.findMany.mockResolvedValue([]);
    configService.get.mockImplementation((key: string) => {
      if (key === 'app.selfOrderingPaymentReconcileBatchSize') return 5;
      if (key === 'app.selfOrderingPaymentReconcileWindowMinutes') return 10;
      if (key === 'app.selfOrderingPaymentReconcileMinAgeSeconds') return 3;
      return undefined;
    });

    await service.reconcile();

    const call = prisma.selfOrder.findMany.mock.calls[0][0];
    expect(call.take).toBe(5);
    const { gte, lt } = call.where.createdAt;
    expect(lt.getTime() - gte.getTime()).toBeCloseTo(10 * 60_000 - 3_000, -2);
  });
});
