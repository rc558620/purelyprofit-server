/**
 * S12 数据对账（隔离 PostgreSQL）：
 * 构造「空间套餐 + 手工加购 + 会员自助已付同款」结账单，核对各口径一致性：
 * 销售单持久化行、销售记录/报表/CSV、销售统计聚合、首页看板、经营分析、
 * 毛利明细(当前 JS 与上一期 SQL)、交班营收(单班/批量/详情)、交班支付汇总与现金流。
 */
import type { PrismaService } from '../src/prisma/prisma.service';
import {
  createS11Harness,
  createS11Prisma,
  readVoucherAndOpen,
} from './s11-space-package.harness';
import {
  buildSpacePackageInput,
  createS11Product,
  createS11SpacePackageProduct,
  createS11StoreEnv,
  createS11VoucherOrder,
} from './s11-space-package.fixtures';
import { resolveSalesRecordAmountsFromOrder } from '../src/purely-profit/operations/sales-record/sales-record.domain';
import { aggregateReportRows } from '../src/purely-profit/operations/sales-record/sales-record-report-aggregation';
import { buildCsvRowFromOrder } from '../src/purely-profit/operations/sales-record/sales-record-report-csv';
import { aggregateOrderStats } from '../src/purely-profit/operations/sales-record/sales-record.query';
import type { SalesReportOrder } from '../src/purely-profit/operations/sales-record/sales-record-report.query';
import {
  loadDashboardHomeStatsData,
  loadDashboardHomeTrendRows,
} from '../src/purely-profit/dashboard/dashboard-home/dashboard-home.query';
import { loadRecentDailyRevenue } from '../src/purely-profit/dashboard/dashboard-home/dashboard-home.activities.query';
import { fetchBusinessAnalysisMetrics } from '../src/purely-profit/dashboard/business-analysis/business-analysis.query';
import { fetchProfitRows } from '../src/purely-profit/dashboard/profit-detail/profit-detail.query';
import { aggregateSales } from '../src/purely-profit/dashboard/profit-detail/profit-detail.domain';
import { HandoverRecordsRevenueService } from '../src/purely-profit/operations/handover/handover-records-revenue.service';
import {
  loadSettledSpaceSessions,
  sumSettledSpaceRevenueDbCents,
} from '../src/purely-profit/operations/handover/handover-revenue.loaders';
import { loadPaymentOrderItems } from '../src/purely-profit/operations/handover/handover-records-revenue.query';
import { mapPaymentItems } from '../src/purely-profit/operations/handover/handover-page-payment';

jest.setTimeout(120_000);

describe('S12 空间套餐数据对账（真实库）', () => {
  let prisma: PrismaService;

  beforeAll(async () => {
    prisma = createS11Prisma();
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('套餐 198 + 手工加购 36 + 会员自助已付同款 24：各出口营业额 234 / 利润 50 一致', async () => {
    const env = await createS11StoreEnv(prisma);
    const h = createS11Harness(prisma, env);
    const customer = await prisma.marketingCustomer.create({
      data: {
        storeId: env.storeId,
        name: '对账顾客',
        phone: '13800138000',
        balance: 10000,
      },
    });
    const beer = await createS11Product(prisma, env.storeId, {
      name: '对账啤酒',
      priceFen: 1200,
      costFen: 800,
      stock: 100,
    });
    const product = await createS11SpacePackageProduct(prisma, env, {
      name: '对账套餐',
      priceYuan: 198,
      personCount: 4,
      spacePackage: buildSpacePackageInput({
        spacePolicy: 'waived',
        lines: [{ kind: 'goods', productId: beer.id, quantity: 20 }],
      }),
    });
    const voucherOrder = await createS11VoucherOrder(prisma, env, {
      productId: product.id,
      packageVersion: product.packageVersion,
      paidAmountFen: 19800,
      quantity: 1,
      personCount: 4,
    });
    const { sessionId } = await readVoucherAndOpen(
      h,
      voucherOrder,
      env.spaceId,
      {
        customerId: customer.id,
      },
    );
    // 手工加购 3 瓶（手写加单写库存联动）
    await h.services.write.addItemsToSession(
      env.user,
      sessionId,
      {
        items: [
          {
            productId: String(beer.id),
            productName: '对账啤酒',
            categoryName: '酒水',
            salePrice: 12,
            profit: 4,
            quantity: 3,
          },
        ],
        inventorySyncMode: 'server',
      } as never,
      {
        ensureCanAccessStore: () => Promise.resolve(undefined),
        canAccessStoreWithPermission: () => Promise.resolve(true),
        findOperatorStaffIdForStore: () => Promise.resolve(env.ownerStaffId),
      },
    );
    // 会员自助已付同款 2 瓶（sourceType=member_self_order）
    await prisma.spaceSessionItem.create({
      data: {
        sessionId,
        productId: String(beer.id),
        productName: '对账啤酒',
        categoryName: '酒水',
        salePrice: 1200,
        profit: 400,
        quantity: 2,
        sortOrder: 99,
        sourceType: 'member_self_order',
        sourceChannel: 'wechat',
        sourceOrderNo: `S12SELF-${env.tag}`,
        sourceOrderItemId: 1,
      },
    });
    await prisma.spaceSession.update({
      where: { id: sessionId },
      data: { updatedAt: new Date() },
    });

    const preview = await h.services.checkout.previewSpaceSessionCheckout(
      env.user,
      sessionId,
      {},
    );
    expect(preview.preview).toMatchObject({
      itemsCost: 60, // 手工 36 + 自助 24
      selfOrderDeduction: 24,
      packageConsumption: 198,
      totalAmount: 36,
    });
    const checkout = await h.services.checkout.checkoutSpaceSession(
      env.user,
      sessionId,
      {
        paymentMethod: 'cash',
        lockId: preview.lockId,
        lockedAt: preview.lockedAt,
        expectedPayable: 0,
        settlements: [
          {
            kind: 'balance',
            target: 'total',
            assetId: String(customer.id),
            amount: 36,
          },
        ],
      },
    );
    const saleOrderId = Number(checkout.salesOrder.id);

    // 1) 持久化销售单
    const persisted = await prisma.saleOrder.findUniqueOrThrow({
      where: { id: saleOrderId },
      include: { items: { orderBy: { id: 'asc' } } },
    });
    expect(persisted).toMatchObject({
      totalRevenue: 23400,
      totalProfit: 5000,
      balancePaidAmount: 3600,
    });
    expect(persisted.items.map((item) => item.productName)).toEqual([
      '对账啤酒',
      '对账啤酒',
      '对账啤酒 · 自助下单抵扣',
      '对账套餐（团购套餐）',
      '团购套餐已付',
    ]);
    // 2) 现金流：平台套餐已付 198；现场尾款 36 由储值余额抵扣，不是门店现场现金
    //    现场现金流 + 余额收款构成 = 营业额
    const cashFlows = await prisma.financeCashFlowRecord.findMany({
      where: { saleOrderId },
      orderBy: { id: 'asc' },
    });
    expect(cashFlows.map((flow) => [flow.amount, flow.payment])).toEqual([
      [19800, 'platform'],
    ]);
    const cashFlowTotal = cashFlows.reduce((sum, flow) => sum + flow.amount, 0);
    expect(cashFlowTotal).toBe(
      persisted.totalRevenue - persisted.balancePaidAmount,
    );

    const now = Date.now();
    const rangeStart = now - 3_600_000;
    const rangeEnd = now + 3_600_000;
    const orderDate = persisted.date.getTime();
    const dayStart = Math.min(orderDate, rangeStart);
    const dayEnd = Math.max(orderDate, rangeEnd);

    const reportOrder = {
      ...persisted,
      spaceSession: { hourlyRate: null, space: null },
      scanOrderId: null,
      customerPaymentMethod: null,
      voucherFaceAmount: null,
      grouponPlatform: null,
      voucherPlatform: null,
    } as unknown as SalesReportOrder;

    // 3) 销售记录金额域（列表/详情/报表/CSV 共用）
    const amounts = resolveSalesRecordAmountsFromOrder(reportOrder);
    expect(amounts).toMatchObject({
      totalRevenue: 234,
      totalProfit: 50,
    });
    const reportRows = aggregateReportRows(
      [reportOrder],
      new Map([[saleOrderId, amounts]]),
    );
    expect(reportRows.reduce((sum, row) => sum + row.revenue, 0)).toBeCloseTo(
      234,
      2,
    );
    const csvRow = buildCsvRowFromOrder(reportOrder as never);
    expect(Number(String(csvRow[3]).replace('\t', ''))).toBe(234);
    expect(Number(String(csvRow[4]).replace('\t', ''))).toBe(50);

    // 4) 销售统计 SQL 聚合（销售统计卡 / 空间看板今日已结账）
    const stats = await aggregateOrderStats(prisma, env.storeId, {
      start: dayStart,
      end: dayEnd,
    });
    expect(stats).toEqual({
      totalRevenue: 234,
      totalProfit: 50,
      orderCount: 1,
    });

    // 5) 首页看板：当期销售对比 + 趋势 + 近期日营收
    const homeStats = await loadDashboardHomeStatsData(prisma, {
      storeId: env.storeId,
      currentRange: { start: dayStart, end: dayEnd },
      compareRange: {
        start: dayStart - 86_400_000,
        end: dayStart - 1,
      },
    });
    expect(homeStats.currentSales).toMatchObject({
      revenue: 234,
      profit: 50,
      orderCount: 1,
    });
    const trendRows = await loadDashboardHomeTrendRows(prisma, {
      storeId: env.storeId,
      period: 'today',
      currentRange: { start: dayStart, end: dayEnd },
    });
    expect(
      trendRows.reduce((sum, row) => sum + Number(row.revenue ?? 0), 0),
    ).toBe(23400);
    const recentRows = await loadRecentDailyRevenue(
      prisma,
      env.storeId,
      dayStart,
      dayEnd,
    );
    expect(
      recentRows.reduce((sum, row) => sum + Number(row.revenue ?? 0), 0),
    ).toBe(23400);

    // 6) 经营分析：当期汇总 / 日趋势 / 对比期 SQL
    const accessible = {
      start: dayStart,
      end: dayEnd,
      clamped: false,
      empty: false,
    };
    const analysis = await fetchBusinessAnalysisMetrics(
      prisma,
      env.storeId,
      accessible,
      accessible,
    );
    const summary = analysis.salesSummaryRow;
    expect(Number(summary.currentRevenue ?? 0)).toBe(23400);
    expect(Number(summary.currentProfit ?? 0)).toBe(5000);
    expect(Number(summary.previousRevenue ?? 0)).toBe(23400);
    expect(Number(summary.previousProfit ?? 0)).toBe(5000);

    // 7) 毛利明细：当期 JS 聚合 与 上一期 SQL 下推 一致
    const profitRows = await fetchProfitRows(
      prisma,
      env.storeId,
      accessible,
      null,
    );
    const currentProfitAgg = aggregateSales(
      profitRows.saleRows,
      dayStart,
      dayEnd,
    );
    expect(currentProfitAgg.revenue.toDbCents()).toBe(23400);
    expect(currentProfitAgg.totalProfit.toDbCents()).toBe(5000);
    expect(currentProfitAgg.goodsCost.toDbCents()).toBe(18400);
    const previousProfitRows = await fetchProfitRows(
      prisma,
      env.storeId,
      { start: 0, end: 0, clamped: false, empty: false },
      accessible,
    );
    expect(previousProfitRows.previousTotals).toMatchObject({
      revenueCents: 23400,
      profitCents: 5000,
      goodsCostCents: 18400,
      orderCount: 1,
    });

    // 8) 交班：单班 / 批量 / 详情会话营收、支付方式汇总
    const shiftRange = { startAt: new Date(dayStart), endAt: new Date(dayEnd) };
    const handoverService = new HandoverRecordsRevenueService(prisma);
    expect(
      await handoverService.countRecordRevenue(env.storeId, shiftRange),
    ).toBe(234);
    expect(
      await handoverService.countRecordRevenueBatch(env.storeId, [shiftRange]),
    ).toEqual([234]);
    const settledSessions = await loadSettledSpaceSessions(
      prisma,
      env.storeId,
      shiftRange,
    );
    expect(sumSettledSpaceRevenueDbCents(settledSessions)).toBe(23400);
    const paymentItems = mapPaymentItems(
      await loadPaymentOrderItems(prisma, env.storeId, {
        storeId: env.storeId,
      }),
    );
    const paymentByMethod = new Map(
      paymentItems.map((item) => [item.method, item.amount]),
    );
    expect(paymentByMethod.get('groupon_voucher' as never)).toBe(198);
    // 余额支付现场尾款归入余额桶，不再按结账支付方式虚增现金
    expect(paymentByMethod.get('balance' as never)).toBe(36);
    expect(paymentByMethod.has('cash' as never)).toBe(false);
    expect(
      paymentItems.reduce((sum, item) => sum + item.amount, 0),
    ).toBeCloseTo(234, 2);

    // 9) 看板今日已结账统计与销售单一致
    const summaryStats =
      await h.services.dashboardSummary.buildTodaySettledSessionStats(
        env.storeId,
      );
    expect(summaryStats).toEqual({ todaySettled: 1, todayRevenue: 234 });
  });
});
