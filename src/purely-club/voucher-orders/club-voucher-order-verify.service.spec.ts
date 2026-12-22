// 团购券用户自核销回归：事务内先 FOR UPDATE 锁券、持锁后用数据库时间校验有效期再写入，并按类型广播。
import type { PrismaService } from '../../prisma/prisma.service';
import type { ScanOrderingRealtimeService } from '../scan-ordering/scan-ordering-realtime.service';
import { ClubVoucherOrderVerifyService } from './club-voucher-order-verify.service';

const NOW_UTC = new Date('2026-12-15T04:00:00.000Z');

const buildLockedRow = (overrides: Record<string, unknown> = {}) => ({
  id: 1,
  orderNo: 'VO1',
  storeId: 11,
  voucherCode: 'VC1',
  status: 'pending',
  verifyAt: null,
  usedAt: null,
  usedSessionId: null,
  usedScanOrderId: null,
  usage: 'space',
  refundNo: null,
  ...overrides,
});

const buildClockRow = (overrides: Record<string, unknown> = {}) => ({
  notExpired: true,
  nowUtc: NOW_UTC,
  ...overrides,
});

describe('ClubVoucherOrderVerifyService', () => {
  const prisma = {
    $queryRaw: jest.fn(),
    $transaction: jest.fn(),
  };
  const realtimeService = {
    publishVoucherOrderStatusChanged: jest.fn(),
  };
  let service: ClubVoucherOrderVerifyService;

  /** 设置本次事务内 raw 查询返回：加锁读行、持锁时钟、写回 verify_at */
  const queueRawResults = (
    lockedRows: unknown[],
    clockRow: unknown,
    updateRows: unknown[] = [{ verify_at: NOW_UTC }],
    expiredRows: unknown[] = [],
  ): void => {
    prisma.$queryRaw
      .mockResolvedValueOnce(lockedRows)
      .mockResolvedValueOnce(clockRow ? [clockRow] : [])
      .mockResolvedValueOnce(updateRows);
    if (expiredRows.length > 0) {
      prisma.$queryRaw.mockResolvedValueOnce(expiredRows);
    }
  };

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.$queryRaw.mockReset();
    prisma.$transaction.mockImplementation(
      async (fn: (client: unknown) => Promise<unknown>) => fn(prisma),
    );
    service = new ClubVoucherOrderVerifyService(
      prisma as unknown as PrismaService,
      realtimeService as unknown as ScanOrderingRealtimeService,
    );
  });

  it('餐饮固定套餐券允许顾客自助核销并广播状态变更', async () => {
    queueRawResults(
      [buildLockedRow({ usage: 'scan_ordering' })],
      buildClockRow(),
    );

    const result = await service.verifyVoucherOrder(
      { user: { id: 201 } } as never,
      'VO1',
    );

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(3);

    // 1) 先按「订单号 + 当前用户」FOR UPDATE 锁券
    const [lockSqlParts, lockOrderNo, lockUserId] = prisma.$queryRaw.mock
      .calls[0] as [string[], string, number];
    const lockSql = lockSqlParts.join('?');
    expect(lockSql).toContain('FOR UPDATE');
    expect(lockSql).toContain('WHERE order_no = ?');
    expect(lockSql).toContain('user_id = ?');
    expect(lockOrderNo).toBe('VO1');
    expect(lockUserId).toBe(201);

    // 2) 拿到锁后再用数据库时间判定有效期
    const clockSqlParts = prisma.$queryRaw.mock.calls[1][0] as string[];
    const clockSql = clockSqlParts.join('?');
    expect(clockSql).toContain('clock_timestamp() AT TIME ZONE');
    expect(clockSql).toContain('notExpired');

    // 3) 持锁写入：与退款占位、商家核销绑定互斥，verify_at 使用数据库时钟
    const [updateSqlParts, updateOrderId] = prisma.$queryRaw.mock.calls[2] as [
      string[],
      number,
    ];
    const updateSql = updateSqlParts.join('?');
    expect(updateOrderId).toBe(1);
    expect(updateSql).toContain("SET status = 'used'");
    expect(updateSql).toContain(
      "verify_at = (statement_timestamp() AT TIME ZONE 'UTC')",
    );
    expect(updateSql).toContain(
      "expires_at > (statement_timestamp() AT TIME ZONE 'UTC')",
    );
    expect(updateSql).toContain('refund_no IS NULL');
    expect(updateSql).toContain('used_scan_order_id IS NULL');

    expect(result).toMatchObject({ orderNo: 'VO1', status: 'used' });
    expect(result.verifyAt).toBe('2026-12-15 12:00');
    expect(
      realtimeService.publishVoucherOrderStatusChanged,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        storeId: 11,
        orderNo: 'VO1',
        status: 'used',
      }),
    );
  });

  it('已绑定开台会话的 used 券再次核销直接拒绝（不可重新核销）', async () => {
    queueRawResults(
      [
        buildLockedRow({
          status: 'used',
          verifyAt: NOW_UTC,
          usedSessionId: 88,
        }),
      ],
      buildClockRow(),
    );

    await expect(
      service.verifyVoucherOrder({ user: { id: 201 } } as never, 'VO1'),
    ).rejects.toThrow('该团购券已到店履约使用，无需重复核销');
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);
    expect(
      realtimeService.publishVoucherOrderStatusChanged,
    ).not.toHaveBeenCalled();
  });

  it('餐饮券已使用状态幂等返回（不重复写入、不广播）', async () => {
    queueRawResults(
      [
        buildLockedRow({
          usage: 'scan_ordering',
          status: 'used',
          verifyAt: NOW_UTC,
        }),
      ],
      buildClockRow(),
    );

    const result = await service.verifyVoucherOrder(
      { user: { id: 201 } } as never,
      'VO1',
    );

    expect(result).toMatchObject({ orderNo: 'VO1', status: 'used' });
    // 仅锁券 + 时钟校验，不再执行 UPDATE
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);
    expect(
      realtimeService.publishVoucherOrderStatusChanged,
    ).not.toHaveBeenCalled();
  });

  it('顾客已自核销但未履约且已过期的 used 券：按过期拒绝而非幂等成功', async () => {
    queueRawResults(
      [
        buildLockedRow({
          usage: 'scan_ordering',
          status: 'used',
          verifyAt: NOW_UTC,
          usedAt: null,
          usedSessionId: null,
          usedScanOrderId: null,
        }),
      ],
      buildClockRow({ notExpired: false }),
    );

    await expect(
      service.verifyVoucherOrder({ user: { id: 201 } } as never, 'VO1'),
    ).rejects.toThrow('团购券已过期');
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);
  });

  it('空间券自核销同样走持锁事务写入并广播', async () => {
    queueRawResults([buildLockedRow()], buildClockRow());

    const result = await service.verifyVoucherOrder(
      { user: { id: 201 } } as never,
      'VO1',
    );

    expect(prisma.$queryRaw).toHaveBeenCalledTimes(3);
    expect(result).toMatchObject({ orderNo: 'VO1', status: 'used' });
    expect(
      realtimeService.publishVoucherOrderStatusChanged,
    ).toHaveBeenCalledWith(
      expect.objectContaining({ orderNo: 'VO1', status: 'used' }),
    );
  });

  it('订单不存在时按订单不存在错误返回', async () => {
    queueRawResults([], null);

    await expect(
      service.verifyVoucherOrder({ user: { id: 201 } } as never, 'VO1'),
    ).rejects.toThrow('团购券订单不存在');
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it('顾客自核销后发起退款的 used 券：旧页面再次核销按退款处理中拒绝，不再幂等返回成功', async () => {
    queueRawResults(
      [
        buildLockedRow({
          status: 'used',
          verifyAt: NOW_UTC,
          refundNo: 'RF1',
        }),
      ],
      buildClockRow(),
    );

    await expect(
      service.verifyVoucherOrder({ user: { id: 201 } } as never, 'VO1'),
    ).rejects.toThrow('退款处理中');
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);
  });

  it('等待行锁期间券已到期：拿到锁后按数据库时间校验拒绝，不写入 used', async () => {
    queueRawResults([buildLockedRow()], buildClockRow({ notExpired: false }));

    await expect(
      service.verifyVoucherOrder({ user: { id: 201 } } as never, 'VO1'),
    ).rejects.toThrow('团购券已过期');
    // 只执行了加锁与时钟校验，没有执行 UPDATE
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);
  });

  it('等待行锁后发现已被退款占位：按退款处理中拒绝', async () => {
    queueRawResults([buildLockedRow({ refundNo: 'RF2' })], buildClockRow());

    await expect(
      service.verifyVoucherOrder({ user: { id: 201 } } as never, 'VO1'),
    ).rejects.toThrow('退款处理中');
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);
  });

  it('校验通过后到写入之间券过期：UPDATE 自带有效期条件未命中，按过期错误返回', async () => {
    queueRawResults(
      [buildLockedRow()],
      buildClockRow(),
      [],
      [{ expired: true }],
    );

    await expect(
      service.verifyVoucherOrder({ user: { id: 201 } } as never, 'VO1'),
    ).rejects.toThrow('团购券已过期');
    // 第 4 次查询：确认 UPDATE 未命中后可回读过期判定
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(4);
    expect(
      realtimeService.publishVoucherOrderStatusChanged,
    ).not.toHaveBeenCalled();
  });

  it('持锁后写入被并发状态变化拒绝且未过期：不再误报成功', async () => {
    queueRawResults(
      [buildLockedRow()],
      buildClockRow(),
      [],
      [{ expired: false }],
    );

    await expect(
      service.verifyVoucherOrder({ user: { id: 201 } } as never, 'VO1'),
    ).rejects.toThrow('当前订单状态不允许核销');
    expect(
      realtimeService.publishVoucherOrderStatusChanged,
    ).not.toHaveBeenCalled();
  });
});
