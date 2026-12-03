// 未支付订单补偿：扫描口径、订单级节流、失败隔离的回归用例
import { ClubVoucherPaymentReconcileService } from './club-voucher-payment-reconcile.service';

describe('ClubVoucherPaymentReconcileService', () => {
  const buildService = (options?: {
    rows?: Array<{ orderNo: string }>;
    /** 超时未支付且仍有库存预留的订单（第二轮扫描） */
    reserved?: Array<{ orderNo: string }>;
    settled?: string[];
    failing?: string[];
    throttled?: string[];
    released?: string[];
    /** Redis 节流整体不可用（连接关闭） */
    redisDown?: boolean;
  }) => {
    const rows = options?.rows ?? [
      { orderNo: 'VC-1' },
      { orderNo: 'VC-2' },
      { orderNo: 'VC-3' },
    ];
    const prisma = {
      clubVoucherOrder: {
        // 两次扫描的 where 不同：带「预留」条件（库存或积分预占）的是释放阶段
        findMany: jest.fn(
          (args: {
            where: {
              status: string;
              paymentChannel: unknown;
              createdAt: { gte: Date; lt: Date };
              stockReservedQuantity?: unknown;
              OR?: unknown;
            };
            take: number;
          }) =>
            Promise.resolve(
              args.where.OR || args.where.stockReservedQuantity
                ? (options?.reserved ?? [])
                : rows,
            ),
        ),
      },
    };
    const configService = {
      get: jest.fn((key: string) => {
        if (key === 'app.clubVoucherPaymentReconcileBatchSize') return 20;
        if (key === 'app.clubVoucherPaymentReconcileWindowMinutes') return 30;
        if (key === 'app.clubVoucherPaymentReconcileMinAgeSeconds') return 10;
        return undefined;
      }),
    };
    const redisService = {
      setIfAbsent: jest.fn((key: string) =>
        options?.redisDown
          ? Promise.reject(new Error('Connection is closed.'))
          : Promise.resolve(
              !options?.throttled?.includes(key.split(':').pop() ?? ''),
            ),
      ),
    };
    const wechatVerifyService = {
      verifyAndSettleByOrderNo: jest.fn((orderNo: string) => {
        if (options?.failing?.includes(orderNo)) {
          return Promise.reject(new Error('微信查单失败'));
        }
        return Promise.resolve(options?.settled?.includes(orderNo) ?? false);
      }),
      closeAndReleaseUnpaid: jest.fn((orderNo: string) =>
        Promise.resolve(options?.released?.includes(orderNo) ?? false),
      ),
    };

    const service = new ClubVoucherPaymentReconcileService(
      prisma as never,
      configService as never,
      redisService as never,
      wechatVerifyService as never,
    );
    return { service, prisma, redisService, wechatVerifyService };
  };

  it('只扫描「未支付 + 非余额渠道 + 创建时间在窗口内且已过冷却」的订单', async () => {
    const { service, prisma } = buildService();

    await service.reconcile();

    const where = prisma.clubVoucherOrder.findMany.mock.calls[0][0].where;
    expect(where.status).toBe('unpaid');
    // 余额支付在下单请求内同步落账，未支付只可能是失败单，不存在微信已扣款场景
    expect(where.paymentChannel).toEqual({ not: 'balance' });
    expect(where.createdAt.gte).toBeInstanceOf(Date);
    expect(where.createdAt.lt).toBeInstanceOf(Date);
    // 冷却窗口必须存在，避免与用户正在进行的支付抢同一笔
    expect(where.createdAt.lt.getTime()).toBeLessThan(Date.now());
    expect(prisma.clubVoucherOrder.findMany.mock.calls[0][0].take).toBe(20);
  });

  it('核对通过即计入 settled（结算链路会广播新订单事件）', async () => {
    const { service, wechatVerifyService } = buildService({
      settled: ['VC-1', 'VC-3'],
    });

    const summary = await service.reconcile();

    expect(summary).toMatchObject({
      scanned: 3,
      settled: 2,
      unsettled: 1,
      failed: 0,
    });
    expect(wechatVerifyService.verifyAndSettleByOrderNo).toHaveBeenCalledTimes(
      3,
    );
  });

  it('命中订单级节流时跳过查单，不打爆商户接口', async () => {
    const { service, wechatVerifyService } = buildService({
      throttled: ['VC-2'],
    });

    const summary = await service.reconcile();

    expect(summary.throttled).toBe(1);
    expect(wechatVerifyService.verifyAndSettleByOrderNo).toHaveBeenCalledTimes(
      2,
    );
    expect(
      wechatVerifyService.verifyAndSettleByOrderNo,
    ).not.toHaveBeenCalledWith('VC-2');
  });

  it('Redis 节流抛错（连接关闭）：切进程内节流继续补账，不整轮跳过', async () => {
    const { service, wechatVerifyService } = buildService({
      redisDown: true,
      settled: ['VC-1'],
    });

    const summary = await service.reconcile();

    // 节流故障不能放大成「不补账」：仍要对三笔订单查单
    expect(wechatVerifyService.verifyAndSettleByOrderNo).toHaveBeenCalledTimes(
      3,
    );
    expect(summary.throttled).toBe(0);
    expect(summary.settled).toBe(1);
  });

  it('单笔查单失败只影响该笔，其余继续核对', async () => {
    const { service } = buildService({
      settled: ['VC-1'],
      failing: ['VC-2'],
    });

    const summary = await service.reconcile();

    expect(summary.settled).toBe(1);
    expect(summary.failed).toBe(1);
    expect(summary.unsettled).toBe(1);
  });

  it('超时未支付的预留库存：关单后释放并单独计入 released', async () => {
    const { service, wechatVerifyService } = buildService({
      reserved: [{ orderNo: 'VC-9' }],
      released: ['VC-9'],
    });

    const summary = await service.reconcile();

    expect(wechatVerifyService.closeAndReleaseUnpaid).toHaveBeenCalledWith(
      'VC-9',
    );
    expect(summary.released).toBe(1);
  });

  it('关单/释放异常不计入 released，留待下一轮重试', async () => {
    const { service, wechatVerifyService } = buildService({
      reserved: [{ orderNo: 'VC-9' }],
    });
    wechatVerifyService.closeAndReleaseUnpaid.mockRejectedValue(
      new Error('微信关单失败'),
    );

    const summary = await service.reconcile();

    expect(summary.released).toBe(0);
  });
});
