import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { ClubScanOrderingWechatVerifyService } from './club-scan-ordering-wechat-verify.service';
import { ScanOrderingPaymentReconcileService } from './scan-ordering-payment-reconcile.service';

/**
 * 扫码点餐未支付订单补偿。
 *
 * 背景缺陷：微信回调不可达时，订单只能等顾客点「返回商家」触发 C 端查单才落账，
 * 表现为「支付成功但商家端一直收不到新订单通知」。本任务由服务端主动查单补落账。
 */
describe('ScanOrderingPaymentReconcileService', () => {
  const prisma = {
    scanOrders: { findMany: jest.fn() },
  };
  const configService = {
    get: jest.fn(),
  };
  const redisService = {
    setIfAbsent: jest.fn(),
  };
  const wechatVerifyService = {
    verifyAndSettle: jest.fn(),
  };

  const service = new ScanOrderingPaymentReconcileService(
    prisma as unknown as PrismaService,
    configService as unknown as ConfigService,
    redisService as unknown as RedisService,
    wechatVerifyService as unknown as ClubScanOrderingWechatVerifyService,
  );

  beforeEach(() => {
    jest.clearAllMocks();
    configService.get.mockReturnValue(undefined);
    redisService.setIfAbsent.mockResolvedValue(true);
  });

  it('只扫描窗口内仍有在途微信支付尝试的未支付订单', async () => {
    prisma.scanOrders.findMany.mockResolvedValue([]);

    await service.reconcile();

    const where = prisma.scanOrders.findMany.mock.calls[0][0].where;
    expect(where).toEqual(
      expect.objectContaining({
        status: 'pending_payment',
        paymentStatus: 'unpaid',
        deletedAt: null,
        clubUserId: { not: null },
        paymentAttempts: {
          some: {
            paymentChannel: 'wechat_jsapi',
            status: { in: ['created', 'paying'] },
          },
        },
      }),
    );
    expect(where.createdAt.gte).toBeInstanceOf(Date);
    expect(where.createdAt.lt).toBeInstanceOf(Date);
  });

  it('微信侧已支付：补落账（结算链路会广播商家端新订单事件）', async () => {
    prisma.scanOrders.findMany.mockResolvedValue([{ id: 1026, clubUserId: 9 }]);
    wechatVerifyService.verifyAndSettle.mockResolvedValue(true);

    const summary = await service.reconcile();

    expect(wechatVerifyService.verifyAndSettle).toHaveBeenCalledWith(9, 1026, {
      force: true,
    });
    expect(summary).toEqual(
      expect.objectContaining({ scanned: 1, settled: 1, unsettled: 0 }),
    );
  });

  it('微信侧仍未支付：只计数，不改订单', async () => {
    prisma.scanOrders.findMany.mockResolvedValue([{ id: 1027, clubUserId: 9 }]);
    wechatVerifyService.verifyAndSettle.mockResolvedValue(false);

    const summary = await service.reconcile();

    expect(summary).toEqual(
      expect.objectContaining({ settled: 0, unsettled: 1, failed: 0 }),
    );
  });

  it('同订单命中查单节流：本轮跳过，不请求微信', async () => {
    prisma.scanOrders.findMany.mockResolvedValue([{ id: 1028, clubUserId: 9 }]);
    redisService.setIfAbsent.mockResolvedValue(false);

    const summary = await service.reconcile();

    expect(redisService.setIfAbsent).toHaveBeenCalledWith(
      'club:scan-order-payment-reconcile:1028',
      expect.any(String),
      20,
    );
    expect(wechatVerifyService.verifyAndSettle).not.toHaveBeenCalled();
    expect(summary.throttled).toBe(1);
  });

  it('Redis 节流抛错（连接关闭）：切进程内节流继续补账，不跳过也不抛出', async () => {
    prisma.scanOrders.findMany.mockResolvedValue([{ id: 1031, clubUserId: 9 }]);
    redisService.setIfAbsent.mockRejectedValue(
      new Error('Connection is closed.'),
    );
    wechatVerifyService.verifyAndSettle.mockResolvedValue(true);

    const summary = await service.reconcile();

    // 节流是优化不是正确性依赖：Redis 挂了也必须继续查单补账，
    // 否则支付成功要等顾客点「返回商家」才出订单（真实故障）
    expect(wechatVerifyService.verifyAndSettle).toHaveBeenCalledWith(9, 1031, {
      force: true,
    });
    expect(summary).toEqual(
      expect.objectContaining({ scanned: 1, settled: 1, throttled: 0 }),
    );
  });

  it('Redis 不可用时由进程内节流拦住重复查单', async () => {
    prisma.scanOrders.findMany.mockResolvedValue([{ id: 1032, clubUserId: 9 }]);
    redisService.setIfAbsent.mockRejectedValue(
      new Error('Connection is closed.'),
    );
    wechatVerifyService.verifyAndSettle.mockResolvedValue(false);

    await service.reconcile();
    const second = await service.reconcile();

    expect(wechatVerifyService.verifyAndSettle).toHaveBeenCalledTimes(1);
    expect(second.throttled).toBe(1);
  });

  it('单笔核对失败不影响其它订单落账', async () => {
    prisma.scanOrders.findMany.mockResolvedValue([
      { id: 1029, clubUserId: 9 },
      { id: 1030, clubUserId: 9 },
    ]);
    wechatVerifyService.verifyAndSettle
      .mockRejectedValueOnce(new Error('商户配置缺失'))
      .mockResolvedValueOnce(true);

    const summary = await service.reconcile();

    expect(summary).toEqual(
      expect.objectContaining({ scanned: 2, failed: 1, settled: 1 }),
    );
  });

  it('配置可覆盖批次/窗口/最小等待时间', async () => {
    prisma.scanOrders.findMany.mockResolvedValue([]);
    configService.get.mockImplementation((key: string) => {
      if (key === 'app.scanOrderingPaymentReconcileBatchSize') return 5;
      if (key === 'app.scanOrderingPaymentReconcileWindowMinutes') return 10;
      if (key === 'app.scanOrderingPaymentReconcileMinAgeSeconds') return 3;
      return undefined;
    });

    await service.reconcile();

    const call = prisma.scanOrders.findMany.mock.calls[0][0];
    expect(call.take).toBe(5);
    const { gte, lt } = call.where.createdAt;
    // 窗口 10 分钟 / 最小等待 3 秒
    expect(gte.getTime()).toBeGreaterThan(0);
    expect(lt.getTime() - gte.getTime()).toBeCloseTo(10 * 60_000 - 3_000, -2);
  });
});
