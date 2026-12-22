/**
 * 空间看板今日统计单测：todaySettled 统计所有今日销售单；
 * todayRevenue 与销售记录页同口径（从 sale_order_items 聚合实际消费，
 * 排除预付款/续费抵扣负项行并扣除退款），避免「预付 > 消费」结账单拉低营业额。
 */
import { SpaceDashboardSummaryService } from './space-dashboard-summary.service';
import { aggregateOrderStats } from '../sales-record/sales-record.query';

jest.mock('../sales-record/sales-record.query', () => ({
  aggregateOrderStats: jest.fn(),
}));

describe('SpaceDashboardSummaryService.buildTodaySettledSessionStats', () => {
  let service: SpaceDashboardSummaryService;
  let countMock: jest.Mock;
  const aggregateMock = aggregateOrderStats as jest.MockedFunction<
    typeof aggregateOrderStats
  >;

  beforeEach(() => {
    jest.clearAllMocks();
    countMock = jest.fn();
    service = new SpaceDashboardSummaryService({
      saleOrder: { count: countMock },
    } as never);
  });

  it('营业额与结账次数复用同一次聚合，不再单独 COUNT 今日订单', async () => {
    aggregateMock.mockResolvedValue({
      totalRevenue: 2675,
      totalProfit: 1000,
      orderCount: 5,
    });

    const result = await service.buildTodaySettledSessionStats(42);

    expect(result).toEqual({ todaySettled: 5, todayRevenue: 2675 });
    // 笔数直接取聚合结果的 orderCount，避免对同一批今日订单重复 COUNT
    expect(countMock).not.toHaveBeenCalled();
    expect(aggregateMock).toHaveBeenCalledWith(
      expect.anything(),
      42,
      expect.objectContaining({
        start: expect.any(Number),
        end: expect.any(Number),
      }),
    );
  });

  it('无今日销售单时营业额回落 0', async () => {
    aggregateMock.mockResolvedValue({
      totalRevenue: 0,
      totalProfit: 0,
      orderCount: 0,
    });

    const result = await service.buildTodaySettledSessionStats(42);

    expect(result).toEqual({ todaySettled: 0, todayRevenue: 0 });
  });
});

describe('SpaceDashboardSummaryService.buildDashboardSpaceSummaryBundle', () => {
  const sessionFindMany = jest.fn();
  const reservationFindMany = jest.fn();
  let service: SpaceDashboardSummaryService;

  const buildActiveSessionRow = (overrides: Record<string, unknown> = {}) => ({
    id: 7,
    spaceId: 3,
    guestName: '张三',
    guestPhone: null,
    guestCount: 2,
    billingMode: 'countdown',
    startTime: new Date('2026-11-10T10:00:00+08:00'),
    hourlyRate: null,
    countdownMinutes: 120,
    itemsCost: 0,
    _count: { sessionRenewRecords: 2 },
    autoCheckout: true,
    prepaidPaymentMethod: 'cash',
    prepaidGrouponCode: null,
    prepaidNote: null,
    prepaidAmount: null,
    ...overrides,
  });

  beforeEach(() => {
    jest.clearAllMocks();
    reservationFindMany.mockResolvedValue([]);
    service = new SpaceDashboardSummaryService({
      spaceSession: { findMany: sessionFindMany },
      spaceReservation: { findMany: reservationFindMany },
    } as never);
  });

  it('active 会话只取续费计数，renewCount 与续费行数等价', async () => {
    sessionFindMany.mockResolvedValue([buildActiveSessionRow()]);

    const bundle = await service.buildDashboardSpaceSummaryBundle(42);

    expect(sessionFindMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ storeId: 42 }),
      select: {
        id: true,
        spaceId: true,
        guestName: true,
        guestPhone: true,
        guestCount: true,
        billingMode: true,
        startTime: true,
        hourlyRate: true,
        countdownMinutes: true,
        itemsCost: true,
        _count: { select: { sessionRenewRecords: true } },
        autoCheckout: true,
        prepaidPaymentMethod: true,
        prepaidGrouponCode: true,
        prepaidNote: true,
        prepaidAmount: true,
        voucherOrderId: true,
        packageSpacePolicy: true,
        packageIncludedMinutes: true,
        packageHourlyRateFen: true,
        packagePaidAmountFen: true,
        packageNameSnapshot: true,
        sessionItems: {
          select: {
            sourceType: true,
            salePrice: true,
            quantity: true,
          },
        },
      },
      orderBy: [{ startTime: 'desc' }, { id: 'desc' }],
    });
    expect(bundle.activeSessionSummaryBySpaceId.get(3)).toEqual(
      expect.objectContaining({ sessionId: '7', renewCount: 2 }),
    );
  });

  it('同一空间多个 active 会话仍只保留首个，续费计数为 0 时原样返回 0', async () => {
    sessionFindMany.mockResolvedValue([
      buildActiveSessionRow({ id: 9, _count: { sessionRenewRecords: 0 } }),
      buildActiveSessionRow({ id: 8, _count: { sessionRenewRecords: 5 } }),
    ]);

    const bundle = await service.buildDashboardSpaceSummaryBundle(42);

    expect(bundle.activeSessionSummaryBySpaceId.size).toBe(1);
    expect(bundle.activeSessionSummaryBySpaceId.get(3)).toEqual(
      expect.objectContaining({ sessionId: '9', renewCount: 0 }),
    );
  });

  it('空间套餐看板摘要：含时 180 分钟边界、剩余/超时分钟与现场待收', async () => {
    const nowSpy = jest
      .spyOn(Date, 'now')
      .mockReturnValue(new Date('2026-11-10T13:00:00+08:00').getTime());
    sessionFindMany.mockResolvedValue([
      buildActiveSessionRow({
        startTime: new Date('2026-11-10T10:00:00+08:00'),
        billingMode: 'mixed',
        itemsCost: 2400,
        voucherOrderId: 501,
        packageSpacePolicy: 'included_minutes',
        packageIncludedMinutes: 180,
        packageHourlyRateFen: 6000,
        packagePaidAmountFen: 39800,
        packageNameSnapshot: '欢享理疗套餐',
        sessionItems: [
          {
            sourceType: 'member_self_order',
            salePrice: 1200,
            quantity: 1,
          },
          { sourceType: null, salePrice: 1200, quantity: 1 },
        ],
      }),
    ]);

    const exactly = await service.buildDashboardSpaceSummaryBundle(42);
    expect(exactly.activeSessionSummaryBySpaceId.get(3)).toEqual(
      expect.objectContaining({
        packageKind: 'space_fixed',
        packageName: '欢享理疗套餐',
        packageSpacePolicy: 'included_minutes',
        packageIncludedMinutes: 180,
        packageHourlyRate: 60,
        packagePaidAmount: 398,
        packageElapsedMinutes: 180,
        packageRemainingMinutes: 0,
        packageOvertimeMinutes: 0,
        spaceFee: 0,
        // 现场待收 = 未支付的套餐外加购 12 + 空间费 0（自助已付 12 不重复收）
        onSitePayable: 12,
      }),
    );

    nowSpy.mockReturnValue(new Date('2026-11-10T13:30:00+08:00').getTime());
    const overtime = await service.buildDashboardSpaceSummaryBundle(42);
    expect(overtime.activeSessionSummaryBySpaceId.get(3)).toEqual(
      expect.objectContaining({
        packageElapsedMinutes: 210,
        packageRemainingMinutes: 0,
        packageOvertimeMinutes: 30,
        spaceFee: 30,
        onSitePayable: 42,
      }),
    );
    nowSpy.mockRestore();
  });

  it('空间套餐另计规则：全程计时收空间费，免空间费恒为 0', async () => {
    const nowSpy = jest
      .spyOn(Date, 'now')
      .mockReturnValue(new Date('2026-11-10T10:30:00+08:00').getTime());
    sessionFindMany.mockResolvedValue([
      buildActiveSessionRow({
        startTime: new Date('2026-11-10T10:00:00+08:00'),
        billingMode: 'mixed',
        itemsCost: 0,
        voucherOrderId: 501,
        packageSpacePolicy: 'separately_timed',
        packageIncludedMinutes: null,
        packageHourlyRateFen: 6000,
        packagePaidAmountFen: 19900,
        packageNameSnapshot: '精油推拿',
        sessionItems: [],
      }),
    ]);

    const separately = await service.buildDashboardSpaceSummaryBundle(42);
    expect(separately.activeSessionSummaryBySpaceId.get(3)).toEqual(
      expect.objectContaining({
        packageOvertimeMinutes: 30,
        spaceFee: 30,
        onSitePayable: 30,
      }),
    );
    expect(
      separately.activeSessionSummaryBySpaceId.get(3)?.packageRemainingMinutes,
    ).toBeUndefined();

    sessionFindMany.mockResolvedValue([
      buildActiveSessionRow({
        startTime: new Date('2026-11-10T10:00:00+08:00'),
        billingMode: 'items',
        itemsCost: 0,
        voucherOrderId: 501,
        packageSpacePolicy: 'waived',
        packageIncludedMinutes: null,
        packageHourlyRateFen: null,
        packagePaidAmountFen: 39800,
        packageNameSnapshot: '欢聚套餐',
        sessionItems: [],
      }),
    ]);
    const waived = await service.buildDashboardSpaceSummaryBundle(42);
    expect(waived.activeSessionSummaryBySpaceId.get(3)).toEqual(
      expect.objectContaining({
        packageSpacePolicy: 'waived',
        packageOvertimeMinutes: 0,
        spaceFee: 0,
        onSitePayable: 0,
      }),
    );
    nowSpy.mockRestore();
  });
});
