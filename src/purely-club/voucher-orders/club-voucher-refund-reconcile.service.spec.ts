// 中断退款补偿：扫描口径、结果统计与告警触发的回归用例
import { ClubVoucherRefundReconcileService } from './club-voucher-refund-reconcile.service';

describe('ClubVoucherRefundReconcileService', () => {
  const buildService = (options?: {
    rows?: Array<{ id: number; orderNo: string }>;
    outcomes?: Record<number, string>;
    failIds?: number[];
  }) => {
    const rows = options?.rows ?? [
      { id: 221, orderNo: 'VC221' },
      { id: 220, orderNo: 'VC220' },
    ];
    const prisma = {
      clubVoucherOrder: {
        findMany: jest.fn().mockResolvedValue(rows),
        update: jest.fn().mockResolvedValue({ refundReconcileAttempts: 1 }),
      },
    };
    const refundService = {
      reconcileInterruptedRefund: jest.fn((orderId: number) => {
        if (options?.failIds?.includes(orderId)) {
          return Promise.reject(new Error('查询微信退款单失败'));
        }
        return Promise.resolve(options?.outcomes?.[orderId] ?? 'processing');
      }),
    };
    const alertService = { send: jest.fn().mockResolvedValue(undefined) };
    const configService = {
      get: jest.fn((key: string) => {
        if (key === 'app.clubVoucherRefundReconcileBatchSize') return 50;
        if (key === 'app.clubVoucherRefundReconcileMinAgeSeconds') return 60;
        return undefined;
      }),
    };

    const service = new ClubVoucherRefundReconcileService(
      prisma as never,
      configService as never,
      refundService as never,
      alertService as never,
    );
    return { service, prisma, refundService, alertService, configService };
  };

  it('只扫描「占位非空 + 仍可退 + 已过冷却窗口」的订单', async () => {
    const { service, prisma } = buildService();

    await service.reconcile();

    const where = prisma.clubVoucherOrder.findMany.mock.calls[0][0].where;
    expect(where.refundNo).toEqual({ not: null });
    expect(where.status).toEqual({ in: ['pending', 'used'] });
    // 冷却窗口必须存在：否则会与用户正在发起的退款请求抢同一笔
    expect(where.updatedAt.lt).toBeInstanceOf(Date);
    expect(where.updatedAt.lt.getTime()).toBeLessThan(Date.now());
  });

  it('按结果分类统计，且只有需要人工介入的结果才告警', async () => {
    const { service, alertService } = buildService({
      rows: [
        { id: 1, orderNo: 'VC1' },
        { id: 2, orderNo: 'VC2' },
        { id: 3, orderNo: 'VC3' },
        { id: 4, orderNo: 'VC4' },
      ],
      outcomes: { 1: 'settled', 2: 'released', 3: 'manual', 4: 'processing' },
    });

    const summary = await service.reconcile();

    expect(summary).toMatchObject({
      scanned: 4,
      settled: 1,
      released: 1,
      manual: 1,
      processing: 1,
      failed: 0,
    });
    // settled / processing 不打扰人；released 与 manual 各一条
    expect(alertService.send).toHaveBeenCalledTimes(2);
    expect(alertService.send.mock.calls.map((call) => call[0].level)).toEqual([
      'warn',
      'error',
    ]);
  });

  it('过期券 CLOSED 人工告警展示 CLOSED，不误报 ABNORMAL 且计入 manual', async () => {
    const { service, alertService } = buildService({
      rows: [{ id: 1, orderNo: 'VC1' }],
      outcomes: { 1: 'manual_closed' },
    });

    const summary = await service.reconcile();

    expect(summary.manual).toBe(1);
    expect(alertService.send).toHaveBeenCalledTimes(1);
    const alert = alertService.send.mock.calls[0][0] as {
      title: string;
      content: string;
    };
    expect(alert.title).toContain('已关闭');
    expect(alert.content).toContain('状态 CLOSED');
    expect(alert.content).not.toContain('ABNORMAL');
  });

  it('单笔失败只影响该笔，其余订单继续收敛', async () => {
    const { service, alertService } = buildService({
      outcomes: { 221: 'settled' },
      failIds: [220],
    });

    const summary = await service.reconcile();

    expect(summary.settled).toBe(1);
    expect(summary.failed).toBe(1);
    expect(alertService.send).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'error',
        suppressKey: 'club-voucher-refund-failed:VC220',
      }),
    );
  });

  it('无待收敛订单时不告警、不逐笔处理', async () => {
    const { service, refundService, alertService } = buildService({ rows: [] });

    const summary = await service.reconcile();

    expect(summary.scanned).toBe(0);
    expect(refundService.reconcileInterruptedRefund).not.toHaveBeenCalled();
    expect(alertService.send).not.toHaveBeenCalled();
  });

  it('按「最近一次尝试」轮转取批次：未尝试过的优先，试过的排到队尾', async () => {
    const { service, prisma } = buildService();

    await service.reconcile();

    // 原实现按 updated_at 升序，异常单（不写库）每轮都被重新选中并把批次占满；
    // 轮转键必须是「最近一次尝试时间」，NULL 优先
    expect(prisma.clubVoucherOrder.findMany.mock.calls[0][0].orderBy).toEqual([
      { refundReconcileAttemptedAt: { sort: 'asc', nulls: 'first' } },
      { updatedAt: 'asc' },
    ]);
  });

  it('processing / manual / 失败都要回写尝试时间，否则下一轮还占队首', async () => {
    const { service, prisma } = buildService({
      rows: [
        { id: 1, orderNo: 'VC1' },
        { id: 2, orderNo: 'VC2' },
        { id: 3, orderNo: 'VC3' },
      ],
      outcomes: { 1: 'processing', 2: 'manual', 3: 'settled' },
      failIds: [3],
    });

    await service.reconcile();

    expect(prisma.clubVoucherOrder.update).toHaveBeenCalledTimes(3);
    for (const [args] of prisma.clubVoucherOrder.update.mock.calls) {
      expect(args.data).toMatchObject({
        refundReconcileAttempts: { increment: 1 },
      });
      expect(args.data.refundReconcileAttemptedAt).toBeInstanceOf(Date);
    }
  });

  it('尝试次数回写失败只隔离在当前订单，不影响其余订单收敛', async () => {
    const { service, prisma, refundService } = buildService({
      rows: [
        { id: 1, orderNo: 'VC1' },
        { id: 2, orderNo: 'VC2' },
      ],
      outcomes: { 1: 'settled', 2: 'settled' },
    });
    prisma.clubVoucherOrder.update.mockRejectedValueOnce(new Error('db down'));

    const summary = await service.reconcile();

    expect(summary.settled).toBe(2);
    expect(refundService.reconcileInterruptedRefund).toHaveBeenCalledTimes(2);
  });
});
