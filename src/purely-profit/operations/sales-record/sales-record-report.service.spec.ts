import { Test, TestingModule } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import type { ServerResponse } from 'node:http';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import { CommerceAccessService } from '../../commerce/commerce-access.service';
import { PlatformMembershipAccessService } from '../../member/platform-membership/platform-membership-access.service';
import { PrismaService } from '../../../prisma/prisma.service';
import { RefreshableCacheService } from '../../../redis/refreshable-cache.service';
import { buildCsvRowFromOrder } from './sales-record-report-csv';
import * as salesRecordDomain from './sales-record.domain';
import * as salesRecordTempFile from './sales-record-report-temp-file';
import { SalesRecordReportService } from './sales-record-report.service';
import type { SaleOrderWithItems } from './sales-record.domain';

describe('SalesRecordReportService', () => {
  let service: SalesRecordReportService;

  const prismaService = {
    saleOrder: {
      findMany: jest.fn(),
    },
    // 规格增强数据源：扫码点餐订单 / 空间会话规格行，默认无数据
    scanOrders: {
      findMany: jest.fn().mockResolvedValue([]),
    },
    spaceSession: {
      findMany: jest.fn().mockResolvedValue([]),
    },
  };

  const refreshableCache = {
    getOrLoadRefreshableJson: jest.fn(),
  };

  const commerceAccessService = {
    resolveViewStoreId: jest.fn(),
  };

  const platformMembershipAccessService = {
    clampHistoryRange: jest.fn(),
    ensureReportExportEnabled: jest.fn(),
  };

  const user: AuthenticatedUser = {
    id: 1,
    email: 'boss@example.com',
    phone: '13800138000',
    name: '老板',
    createdAt: new Date('2026-05-12T00:00:00.000Z'),
    updatedAt: new Date('2026-05-13T00:00:00.000Z'),
    lastActiveAt: null,
    currentMembership: {
      staffId: 8,
      storeId: 18,
      role: 'owner',
      permissions: ['*'],
      isActive: true,
      subjectType: 'owner',
      linkedEmployeeId: null,
      subAccountId: null,
      subAccountRole: null,
      subAccountStatus: null,
      subAccountAssigned: false,
      canAccessHome: true,
      canUseHandover: true,
    },
  };

  beforeEach(async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-05-14T12:00:00.000Z'));
    jest.clearAllMocks();
    platformMembershipAccessService.clampHistoryRange.mockImplementation(
      (_storeId: number, range: { start: number; end: number }) => ({
        start: range.start,
        end: range.end,
        clamped: false,
        empty: false,
      }),
    );
    platformMembershipAccessService.ensureReportExportEnabled.mockResolvedValue(
      undefined,
    );
    refreshableCache.getOrLoadRefreshableJson.mockImplementation(
      async ({ loadValue }: { loadValue: () => Promise<unknown> }) =>
        loadValue(),
    );

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SalesRecordReportService,
        { provide: PrismaService, useValue: prismaService },
        { provide: RefreshableCacheService, useValue: refreshableCache },
        { provide: CommerceAccessService, useValue: commerceAccessService },
        {
          provide: PlatformMembershipAccessService,
          useValue: platformMembershipAccessService,
        },
      ],
    }).compile();

    service = module.get<SalesRecordReportService>(SalesRecordReportService);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('getReport 在导出模式下会校验报表导出权限', async () => {
    commerceAccessService.resolveViewStoreId.mockResolvedValue(18);
    platformMembershipAccessService.ensureReportExportEnabled.mockRejectedValueOnce(
      new Error('forbidden'),
    );

    await expect(
      service.getReport(user, { storeId: 18, period: 'today', export: true }),
    ).rejects.toThrow('forbidden');
    expect(
      platformMembershipAccessService.ensureReportExportEnabled,
    ).toHaveBeenCalledWith(18, false);
  });

  it('getReport 返回报表中心可直接消费的按天商品聚合数据', async () => {
    commerceAccessService.resolveViewStoreId.mockResolvedValue(18);
    prismaService.saleOrder.findMany.mockResolvedValue([
      {
        id: 11,
        storeId: 18,
        operatorStaffId: 8,
        orderNo: '#20260514-001',
        totalRevenue: new Prisma.Decimal('3650'),
        totalProfit: new Prisma.Decimal('920'),
        totalQuantity: 3,
        paymentMethod: 'cash',
        calcMode: 'business',
        note: null,
        date: new Date('2026-05-14T10:00:00.000Z'),
        createdAt: new Date('2026-05-14T10:10:00.000Z'),
        updatedAt: new Date('2026-05-14T10:10:00.000Z'),
        items: [
          {
            id: 101,
            orderId: 11,
            storeId: 18,
            productId: 201,
            productName: '可口可乐 330ml',
            categoryName: '饮品',
            salePrice: new Prisma.Decimal('650'),
            profit: new Prisma.Decimal('250'),
            quantity: 2,
            image: null,
            createdAt: new Date('2026-05-14T10:10:00.000Z'),
          },
          {
            id: 102,
            orderId: 11,
            storeId: 18,
            productId: null,
            productName: '手冲咖啡',
            categoryName: '饮品',
            salePrice: new Prisma.Decimal('2350'),
            profit: new Prisma.Decimal('420'),
            quantity: 1,
            image: null,
            createdAt: new Date('2026-05-14T10:10:00.000Z'),
          },
        ],
      },
      {
        id: 12,
        storeId: 18,
        operatorStaffId: 8,
        orderNo: '#20260513-001',
        totalRevenue: new Prisma.Decimal('1300'),
        totalProfit: new Prisma.Decimal('500'),
        totalQuantity: 2,
        paymentMethod: 'wechat',
        calcMode: 'business',
        note: null,
        date: new Date('2026-05-13T09:00:00.000Z'),
        createdAt: new Date('2026-05-13T09:10:00.000Z'),
        updatedAt: new Date('2026-05-13T09:10:00.000Z'),
        items: [
          {
            id: 103,
            orderId: 12,
            storeId: 18,
            productId: 201,
            productName: '可口可乐 330ml',
            categoryName: '饮品',
            salePrice: new Prisma.Decimal('650'),
            profit: new Prisma.Decimal('250'),
            quantity: 2,
            image: null,
            createdAt: new Date('2026-05-13T09:10:00.000Z'),
          },
        ],
      },
    ]);

    await expect(
      service.getReport(user, {
        storeId: 18,
        period: 'month',
      }),
    ).resolves.toEqual({
      summary: {
        totalQuantity: 5,
        totalRevenue: 49.5,
        orderCount: 2,
        avgOrderValue: 24.75,
      },
      dailySales: [
        {
          id: `${new Date(2026, 4, 14, 0, 0, 0, 0).getTime()}-201`,
          dateLabel: '05/14',
          businessDate: '2026-05-14',
          productName: '可口可乐 330ml',
          quantity: 2,
          revenue: 13,
        },
        {
          id: `${new Date(2026, 4, 14, 0, 0, 0, 0).getTime()}-manual_手冲咖啡`,
          dateLabel: '05/14',
          businessDate: '2026-05-14',
          productName: '手冲咖啡',
          quantity: 1,
          revenue: 23.5,
        },
        {
          id: `${new Date(2026, 4, 13, 0, 0, 0, 0).getTime()}-201`,
          dateLabel: '05/13',
          businessDate: '2026-05-13',
          productName: '可口可乐 330ml',
          quantity: 2,
          revenue: 13,
        },
      ],
    });
  });

  it('getReport 在同日同商品跨订单时按聚合行统计 orderCount', async () => {
    commerceAccessService.resolveViewStoreId.mockResolvedValue(18);
    prismaService.saleOrder.findMany.mockResolvedValue([
      {
        id: 21,
        storeId: 18,
        operatorStaffId: 8,
        orderNo: '#20260514-002',
        totalRevenue: new Prisma.Decimal('1300'),
        totalProfit: new Prisma.Decimal('500'),
        totalQuantity: 2,
        paymentMethod: 'cash',
        calcMode: 'business',
        note: null,
        date: new Date('2026-05-14T09:00:00.000Z'),
        createdAt: new Date('2026-05-14T09:10:00.000Z'),
        updatedAt: new Date('2026-05-14T09:10:00.000Z'),
        items: [
          {
            id: 201,
            orderId: 21,
            storeId: 18,
            productId: 301,
            productName: '鲜奶',
            categoryName: '饮品',
            salePrice: new Prisma.Decimal('650'),
            profit: new Prisma.Decimal('250'),
            quantity: 2,
            image: null,
            createdAt: new Date('2026-05-14T09:10:00.000Z'),
          },
        ],
      },
      {
        id: 22,
        storeId: 18,
        operatorStaffId: 8,
        orderNo: '#20260514-003',
        totalRevenue: new Prisma.Decimal('650'),
        totalProfit: new Prisma.Decimal('250'),
        totalQuantity: 1,
        paymentMethod: 'cash',
        calcMode: 'business',
        note: null,
        date: new Date('2026-05-14T11:00:00.000Z'),
        createdAt: new Date('2026-05-14T11:10:00.000Z'),
        updatedAt: new Date('2026-05-14T11:10:00.000Z'),
        items: [
          {
            id: 202,
            orderId: 22,
            storeId: 18,
            productId: 301,
            productName: '鲜奶',
            categoryName: '饮品',
            salePrice: new Prisma.Decimal('650'),
            profit: new Prisma.Decimal('250'),
            quantity: 1,
            image: null,
            createdAt: new Date('2026-05-14T11:10:00.000Z'),
          },
        ],
      },
    ]);

    await expect(
      service.getReport(user, {
        storeId: 18,
        period: 'today',
      }),
    ).resolves.toMatchObject({
      summary: {
        totalQuantity: 3,
        totalRevenue: 19.5,
        orderCount: 2,
        avgOrderValue: 9.75,
      },
      dailySales: [
        {
          productName: '鲜奶',
          quantity: 3,
          revenue: 19.5,
        },
      ],
    });
  });

  it('CSV 导出商品列包含空间台位费前缀（带空格）', () => {
    const order = {
      id: 50,
      orderNo: '#20260514-050',
      paymentMethod: 'cash',
      customerPaymentMethod: null,
      grouponPlatform: null,
      voucherPlatform: null,
      operatorNameSnapshot: '老板',
      note: null,
      date: new Date('2026-05-14T10:00:00.000Z'),
      refund: null,
      spaceSession: {
        space: { name: 'A01' },
      },
      items: [
        {
          id: 500,
          productId: 54,
          productName: '台位费（固定）',
          categoryName: '台位费',
          salePrice: new Prisma.Decimal('4400'),
          profit: new Prisma.Decimal('4400'),
          quantity: 1,
        },
        {
          id: 501,
          productId: 55,
          productName: '绿茶',
          categoryName: '饮品',
          salePrice: new Prisma.Decimal('1200'),
          profit: new Prisma.Decimal('500'),
          quantity: 2,
        },
      ],
    } as unknown as SaleOrderWithItems;

    const row = buildCsvRowFromOrder(order);
    // 商品列：台位费带空间前缀，普通商品保持原名
    expect(row[1]).toBe('A01 台位费（固定）×1；绿茶×2');
  });

  it('CSV 支付方式列按实际收款来源用「、」拼接（套餐已付 + 现场尾款）', () => {
    const order = {
      id: 51,
      orderNo: '#20260514-051',
      paymentMethod: 'wechat',
      customerPaymentMethod: 'wechat',
      grouponPlatform: null,
      voucherPlatform: null,
      voucherCode: null,
      voucherFaceAmount: null,
      cardDeductAmount: 0,
      balancePaidAmount: 0,
      operatorNameSnapshot: '老板',
      note: null,
      date: new Date('2026-05-14T10:00:00.000Z'),
      refund: null,
      spaceSession: {
        voucherOrderId: 501,
        packageSpacePolicy: 'separately_timed',
        packagePaidAmountFen: 6240,
        space: { name: 'A02' },
        prepaidAmount: null,
        prepaidPaymentMethod: null,
        prepaidCustomerPaymentMethod: null,
        sessionRenewRecords: [],
      },
      items: [
        {
          id: 510,
          productId: null,
          productName: '空间费用 2小时16分钟',
          categoryName: '空间费用',
          salePrice: new Prisma.Decimal('13720'),
          profit: new Prisma.Decimal('13720'),
          quantity: 1,
        },
      ],
    } as unknown as SaleOrderWithItems;

    const row = buildCsvRowFromOrder(order);
    expect(row[5]).toBe('纯利宝团购、微信');
  });

  it('getReport 会为台位费和预付款补充空间名称并按空间拆分聚合', async () => {
    commerceAccessService.resolveViewStoreId.mockResolvedValue(18);
    prismaService.saleOrder.findMany.mockResolvedValue([
      {
        id: 31,
        storeId: 18,
        operatorStaffId: 8,
        orderNo: '#20260514-004',
        totalRevenue: new Prisma.Decimal('3400'),
        totalProfit: new Prisma.Decimal('3400'),
        totalQuantity: 2,
        paymentMethod: 'cash',
        calcMode: 'business',
        note: null,
        date: new Date('2026-05-14T12:00:00.000Z'),
        createdAt: new Date('2026-05-14T12:00:00.000Z'),
        updatedAt: new Date('2026-05-14T12:00:00.000Z'),
        spaceSession: {
          space: {
            name: '大厅A01',
          },
        },
        items: [
          {
            id: 301,
            orderId: 31,
            storeId: 18,
            productId: 401,
            productName: '特调咖啡',
            categoryName: '饮品',
            salePrice: new Prisma.Decimal('2400'),
            profit: new Prisma.Decimal('2400'),
            quantity: 1,
            image: null,
            createdAt: new Date('2026-05-14T12:00:00.000Z'),
          },
          {
            id: 302,
            orderId: 31,
            storeId: 18,
            productId: null,
            productName: '台位费（固定）',
            categoryName: '场地费',
            salePrice: new Prisma.Decimal('1000'),
            profit: new Prisma.Decimal('1000'),
            quantity: 1,
            image: null,
            createdAt: new Date('2026-05-14T12:00:00.000Z'),
          },
        ],
      },
      {
        id: 32,
        storeId: 18,
        operatorStaffId: 8,
        orderNo: '#20260514-005',
        totalRevenue: new Prisma.Decimal('800'),
        totalProfit: new Prisma.Decimal('800'),
        totalQuantity: 1,
        paymentMethod: 'cash',
        calcMode: 'business',
        note: null,
        date: new Date('2026-05-14T12:10:00.000Z'),
        createdAt: new Date('2026-05-14T12:10:00.000Z'),
        updatedAt: new Date('2026-05-14T12:10:00.000Z'),
        spaceSession: {
          space: {
            name: '大厅A02',
          },
        },
        items: [
          {
            id: 303,
            orderId: 32,
            storeId: 18,
            productId: null,
            productName: '台位费（固定）',
            categoryName: '场地费',
            salePrice: new Prisma.Decimal('800'),
            profit: new Prisma.Decimal('800'),
            quantity: 1,
            image: null,
            createdAt: new Date('2026-05-14T12:10:00.000Z'),
          },
        ],
      },
      {
        id: 33,
        storeId: 18,
        operatorStaffId: 8,
        orderNo: '#20260514-006',
        totalRevenue: new Prisma.Decimal('-500'),
        totalProfit: new Prisma.Decimal('-500'),
        totalQuantity: 0,
        paymentMethod: 'wechat',
        calcMode: 'business',
        note: null,
        date: new Date('2026-05-14T12:20:00.000Z'),
        createdAt: new Date('2026-05-14T12:20:00.000Z'),
        updatedAt: new Date('2026-05-14T12:20:00.000Z'),
        spaceSession: {
          space: {
            name: '大厅A01',
          },
        },
        items: [
          {
            id: 304,
            orderId: 33,
            storeId: 18,
            productId: null,
            productName: '预付款',
            categoryName: '场地费',
            salePrice: new Prisma.Decimal('-500'),
            profit: new Prisma.Decimal('-500'),
            quantity: 1,
            image: null,
            createdAt: new Date('2026-05-14T12:20:00.000Z'),
          },
        ],
      },
    ]);

    await expect(
      service.getReport(user, {
        storeId: 18,
        period: 'month',
      }),
    ).resolves.toEqual({
      summary: {
        // 只统计真实商品销量：台位费行与「预付款」负向行均不计件
        totalQuantity: 1,
        totalRevenue: 42,
        orderCount: 3,
        avgOrderValue: 14,
      },
      // 台位费是计时收入，不计入销售件数（与空间结账落库的
      // SaleOrder.totalQuantity 同口径：isNonQuantitySystemItem 排除 SYS_TIME_BILLING）
      dailySales: [
        {
          id: `${new Date(2026, 4, 14, 0, 0, 0, 0).getTime()}-401`,
          dateLabel: '05/14',
          businessDate: '2026-05-14',
          productName: '特调咖啡',
          quantity: 1,
          revenue: 24,
        },
        {
          id: `${new Date(2026, 4, 14, 0, 0, 0, 0).getTime()}-space_大厅A02 台位费（固定）`,
          dateLabel: '05/14',
          businessDate: '2026-05-14',
          productName: '大厅A02 台位费（固定）',
          quantity: 0,
          revenue: 8,
        },
        {
          id: `${new Date(2026, 4, 14, 0, 0, 0, 0).getTime()}-space_大厅A01 台位费（固定）`,
          dateLabel: '05/14',
          businessDate: '2026-05-14',
          productName: '大厅A01 台位费（固定）',
          quantity: 0,
          revenue: 10,
        },
      ],
    });
  });

  /**
   * 空间结账 + 自助下单场景的落库形态：
   * 台位费 68（计时行）、可乐 24（已达单数之一）、可乐 · 自助下单抵扣 -24。
   * 可乐是顾客在小程序侧已在线支付的商品，营收已计入其自身的销售单，
   * 因此本单必须 +24 与 -24 成对出现。
   */
  const buildSelfOrderDeductionFixture = () => ({
    id: 41,
    date: new Date('2026-05-14T11:00:00.000Z'),
    spaceSession: null as null,
    items: [
      {
        id: 501,
        productId: null,
        productName: '台位费（固定）',
        categoryName: '场地费',
        salePrice: new Prisma.Decimal('6800'),
        profit: new Prisma.Decimal('6800'),
        quantity: 1,
      },
      {
        id: 502,
        productId: 401,
        productName: '可乐',
        categoryName: '饮品',
        salePrice: new Prisma.Decimal('2400'),
        profit: new Prisma.Decimal('2400'),
        quantity: 1,
      },
      {
        id: 503,
        productId: null,
        productName: '可乐 · 自助下单抵扣',
        categoryName: '自助下单',
        salePrice: new Prisma.Decimal('-2400'),
        profit: new Prisma.Decimal('-2400'),
        quantity: 1,
      },
    ],
  });

  it('自助下单抵扣行与对应商品行成对计入：营业额不重复扣减、件数不重复累加', async () => {
    commerceAccessService.resolveViewStoreId.mockResolvedValue(18);
    prismaService.saleOrder.findMany.mockResolvedValue([
      buildSelfOrderDeductionFixture(),
    ]);

    const result = await service.getReport(user, {
      storeId: 18,
      period: 'month',
    });

    // 台位费 68 + 可乐 24 - 可乐抵扣 24 = 68：这笔消费已在小程序侧单独
    // 生成销售单，本单只计 0，剔除任一侧都会导致金额重复计算
    expect(result.summary.totalRevenue).toBe(68);
    // 只有真实商品计入件数（可乐 1 件）；抵扣行与台位费行均不计件，
    // 否则同一件商品会被算成 2 件
    expect(result.summary.totalQuantity).toBe(1);
    expect(
      result.dailySales.find((row) => row.productName === '可乐'),
    ).toMatchObject({ quantity: 1, revenue: 24 });
    expect(
      result.dailySales.find(
        (row) => row.productName === '可乐 · 自助下单抵扣',
      ),
    ).toMatchObject({ quantity: 0, revenue: -24 });
  });

  /**
   * 团购券 + 已退款订单的落库形态：
   * - #601 团购券单：台位费 ¥98 毛额、券程（hourlyRate）¥98、券面 ¥35.2
   *   → 券只抵 ¥35.2，明细行必须与汇总同记 ¥35.2（多付的留在券余额）；
   * - #602 普通单 ¥10；
   * - #603 已退款单 ¥50：汇总与明细都不应包含。
   */
  const buildGrouponAndRefundedFixtures = () => [
    {
      id: 601,
      date: new Date('2026-05-14T11:00:00.000Z'),
      scanOrderId: null,
      customerPaymentMethod: 'groupon_voucher',
      voucherFaceAmount: new Prisma.Decimal('3520'),
      refund: null,
      spaceSession: { hourlyRate: new Prisma.Decimal('9800'), space: null },
      items: [
        {
          id: 6011,
          productId: null,
          productName: '台位费 1小时',
          categoryName: '场地费',
          salePrice: new Prisma.Decimal('9800'),
          profit: new Prisma.Decimal('9800'),
          quantity: 1,
        },
      ],
    },
    {
      id: 602,
      date: new Date('2026-05-14T13:00:00.000Z'),
      scanOrderId: null,
      customerPaymentMethod: null,
      voucherFaceAmount: null,
      refund: null,
      spaceSession: null,
      items: [
        {
          id: 6021,
          productId: 701,
          productName: '柠檬水',
          categoryName: '饮品',
          salePrice: new Prisma.Decimal('1000'),
          profit: new Prisma.Decimal('600'),
          quantity: 1,
        },
      ],
    },
    {
      id: 603,
      date: new Date('2026-05-14T14:00:00.000Z'),
      scanOrderId: null,
      customerPaymentMethod: null,
      voucherFaceAmount: null,
      refund: { refundedAt: new Date('2026-05-14T15:00:00.000Z') },
      spaceSession: null,
      items: [
        {
          id: 6031,
          productId: 702,
          productName: '已退商品',
          categoryName: '饮品',
          salePrice: new Prisma.Decimal('5000'),
          profit: new Prisma.Decimal('3000'),
          quantity: 1,
        },
      ],
    },
  ];

  it('团购券订单：明细台位费按券实际抵扣计收，且明细营业额合计 = 汇总营业额', async () => {
    commerceAccessService.resolveViewStoreId.mockResolvedValue(18);
    prismaService.saleOrder.findMany.mockResolvedValue(
      buildGrouponAndRefundedFixtures(),
    );

    const result = await service.getReport(user, {
      storeId: 18,
      period: 'month',
    });

    // 汇总：券抵 35.2 + 柠檬水 10 = 45.2（已退款单不计入）
    expect(result.summary.totalRevenue).toBe(45.2);
    // 明细：台位费行按券实际抵扣记 35.2，而非毛额 98
    expect(
      result.dailySales.find((row) => row.productName.includes('台位费')),
    ).toMatchObject({ quantity: 0, revenue: 35.2 });
    // 恒等式：明细营业额合计 = 汇总营业额
    const dailyRevenueSum = result.dailySales.reduce(
      (sum, row) => sum + row.revenue,
      0,
    );
    expect(Math.round(dailyRevenueSum * 100) / 100).toBe(
      result.summary.totalRevenue,
    );
  });

  it('已退款订单不计入商品明细（与汇总同口径）', async () => {
    commerceAccessService.resolveViewStoreId.mockResolvedValue(18);
    prismaService.saleOrder.findMany.mockResolvedValue(
      buildGrouponAndRefundedFixtures(),
    );

    const result = await service.getReport(user, {
      storeId: 18,
      period: 'month',
    });

    expect(
      result.dailySales.find((row) => row.productName === '已退商品'),
    ).toBeUndefined();
    // 退款单既不计金额也不计笔数：报表、销售卡片、CSV 汇总必须给出同一个
    // 订单数与客单价（3 单中 1 单已退 → 2 单，45.2 / 2 = 22.6）
    expect(result.summary.orderCount).toBe(2);
    expect(result.summary.avgOrderValue).toBe(22.6);
  });

  it('getReport 支持 year 周期并按整年范围查询', async () => {
    commerceAccessService.resolveViewStoreId.mockResolvedValue(18);
    prismaService.saleOrder.findMany.mockResolvedValue([]);

    await expect(
      service.getReport(user, {
        storeId: 18,
        period: 'year',
        year: 2025,
      }),
    ).resolves.toEqual({
      summary: {
        totalQuantity: 0,
        totalRevenue: 0,
        orderCount: 0,
        avgOrderValue: 0,
      },
      dailySales: [],
    });

    expect(prismaService.saleOrder.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          storeId: 18,
          date: {
            gte: new Date(2025, 0, 1, 0, 0, 0, 0),
            lte: new Date(2025, 11, 31, 23, 59, 59, 999),
          },
        }),
      }),
    );
  });

  it('getReport 只查报表聚合所需字段，不加载列表专用关联', async () => {
    commerceAccessService.resolveViewStoreId.mockResolvedValue(18);
    prismaService.saleOrder.findMany.mockResolvedValue([]);

    await service.getReport(user, { storeId: 18, period: 'month' });

    // 金额 / 明细口径字段必须齐全：少查一个字段不会抛错，只会让报表静默
    // 少算金额，因此这条断言是「精简 select」不可回退的安全边界。
    expect(prismaService.saleOrder.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ storeId: 18 }),
        orderBy: [{ date: 'desc' }, { id: 'desc' }],
        select: expect.objectContaining({
          id: true,
          date: true,
          scanOrderId: true,
          paymentMethod: true,
          customerPaymentMethod: true,
          voucherFaceAmount: true,
          refund: { select: { refundedAt: true } },
          items: expect.objectContaining({
            select: expect.objectContaining({
              id: true,
              productId: true,
              productName: true,
              categoryName: true,
              salePrice: true,
              profit: true,
              quantity: true,
            }),
          }),
          spaceSession: {
            select: {
              hourlyRate: true,
              voucherOrderId: true,
              packageSpacePolicy: true,
              packagePaidAmountFen: true,
              packageNameSnapshot: true,
              space: { select: { name: true } },
            },
          },
        }),
      }),
    );

    expect(prismaService.saleOrder.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.not.objectContaining({
          operatorStaff: expect.anything(),
          grouponCode: expect.anything(),
          orderNo: expect.anything(),
          note: expect.anything(),
          createdAt: expect.anything(),
        }),
      }),
    );
  });

  /*
   * 导出走 keyset 游标分批：先扫一遍算汇总（汇总行在文件头部），再扫一遍边取边写。
   * 这两条用例锁住「分批不漏单、不重复、金额与一次性导出同源」。
   */

  /** 导出用的最小订单：金额口径只依赖 items + 券/退款字段 */
  const buildExportOrder = (
    id: number,
    salePrice: string,
  ): SaleOrderWithItems =>
    ({
      id,
      orderNo: `#20260514-${String(id).padStart(4, '0')}`,
      paymentMethod: 'cash',
      customerPaymentMethod: null,
      grouponPlatform: null,
      voucherPlatform: null,
      voucherFaceAmount: null,
      operatorNameSnapshot: '老板',
      note: null,
      date: new Date('2026-05-14T10:00:00.000Z'),
      refund: null,
      spaceSession: null,
      scanOrderId: null,
      items: [
        {
          id,
          productId: 201,
          productName: '可口可乐 330ml',
          categoryName: '饮品',
          salePrice: new Prisma.Decimal(salePrice),
          profit: new Prisma.Decimal('250'),
          quantity: 1,
        },
      ],
    }) as unknown as SaleOrderWithItems;

  /** 从 querySaleOrdersForCsv 下推的 Prisma where 条件提取 keyset 的上一批 id */
  const getKeysetAfterId = (args: {
    where?: {
      AND?: Array<{
        OR?: Array<{ date?: { lt?: Date }; id?: { lt?: number } }>;
      }>;
    };
  }): number | undefined => {
    const andParts = args.where?.AND;
    if (!Array.isArray(andParts)) return undefined;
    for (const part of andParts) {
      if (!Array.isArray(part.OR)) continue;
      for (const branch of part.OR) {
        if (branch.id && typeof branch.id.lt === 'number') {
          return branch.id.lt;
        }
      }
    }
    return undefined;
  };

  const createReplyStub = (): {
    reply: ServerResponse;
    written: string[];
    end: jest.Mock;
  } => {
    const written: string[] = [];
    const end = jest.fn();
    return {
      reply: {
        setHeader: jest.fn(),
        write: jest.fn((chunk: string) => {
          written.push(chunk);
          return true;
        }),
        end,
      } as unknown as ServerResponse,
      written,
      end,
    };
  };

  it('streamReportCsv 会写出汇总前缀与全部明细行并关闭连接', async () => {
    commerceAccessService.resolveViewStoreId.mockResolvedValue(18);
    prismaService.saleOrder.findMany.mockResolvedValue([
      buildExportOrder(11, '650'),
      buildExportOrder(12, '1300'),
    ]);

    const { reply, written, end } = createReplyStub();

    await service.streamReportCsv(reply, user, {
      storeId: 18,
      period: 'today',
    });

    const output = written.join('');
    // 汇总前缀：营业额 6.5 + 13 = 19.5，笔数 2，客单价 9.75
    expect(output).toContain('【统计汇总】');
    expect(output).toContain('19.5');
    expect(output).toContain('#20260514-0011');
    expect(output).toContain('#20260514-0012');
    expect(end).toHaveBeenCalledTimes(1);

    // CSV 行不读操作员角色（省一层关联）；收款构成字段（预付/续费/卡余额）
    // 用于支付方式列按实际来源拼接多标签
    const [[csvArgs]] = prismaService.saleOrder.findMany.mock.calls as Array<
      [{ select: { spaceSession: { select: Record<string, unknown> } } }]
    >;
    expect(csvArgs.select).not.toHaveProperty('operatorStaff');
    expect(csvArgs.select.spaceSession.select).toHaveProperty(
      'sessionRenewRecords',
    );
    expect(csvArgs.select).toHaveProperty('cardDeductAmount');
    expect(csvArgs.select).toHaveProperty('balancePaidAmount');
  });

  it('streamReportCsv 取满一批时会按游标续查，不漏单也不重复', async () => {
    commerceAccessService.resolveViewStoreId.mockResolvedValue(18);

    const TOTAL_ORDERS = 520;
    /** 按游标模拟 keyset 分页：游标之后还有多少条就返回多少条（最多一批） */
    prismaService.saleOrder.findMany.mockImplementation(
      (args: {
        where?: {
          AND?: Array<{
            OR?: Array<{ date?: { lt?: Date }; id?: { lt?: number } }>;
          }>;
        };
        take?: number;
      }) => {
        const startId = getKeysetAfterId(args) ?? 0;
        const remaining = TOTAL_ORDERS - startId;
        const size = Math.min(args.take ?? remaining, remaining);
        return Promise.resolve(
          Array.from({ length: size }, (_, index) =>
            buildExportOrder(startId + index + 1, '100'),
          ),
        );
      },
    );

    const { reply, written, end } = createReplyStub();

    await service.streamReportCsv(reply, user, {
      storeId: 18,
      period: 'today',
    });

    const calls = prismaService.saleOrder.findMany.mock.calls as Array<
      [
        {
          where?: {
            AND?: Array<{
              OR?: Array<{ date?: { lt?: Date }; id?: { lt?: number } }>;
            }>;
          };
          take?: number;
        },
      ]
    >;
    // 单趟扫描 (500 + 20) = 2 次查询，汇总与明细来自同一份扫描结果
    expect(calls).toHaveLength(2);
    // 第二批用上一批末条的 (date, id) 做 keyset 续扫（下推到 where，不依赖锚点行仍存在）
    const afterIds = calls.map(([args]) => getKeysetAfterId(args));
    expect(afterIds).toEqual([undefined, 500]);
    const keysetWhere = JSON.stringify(calls[1][0].where);
    expect(keysetWhere).toContain('"lt":"2026-05-14T10:00:00.000Z"');

    const output = written.join('');
    // 首单与末单都在导出里：520 单 × 1 元
    expect(output).toContain('#20260514-0001');
    expect(output).toContain(`#20260514-0${TOTAL_ORDERS}`);
    expect(output).toContain('520');
    expect(end).toHaveBeenCalledTimes(1);
  });

  it('streamReportCsv 在客户端已断开时不再查询数据库', async () => {
    commerceAccessService.resolveViewStoreId.mockResolvedValue(18);
    const end = jest.fn();
    const reply = {
      destroyed: true,
      writableEnded: false,
      setHeader: jest.fn(),
      write: jest.fn(),
      end,
    } as unknown as ServerResponse;

    await service.streamReportCsv(reply, user, {
      storeId: 18,
      period: 'today',
    });

    expect(prismaService.saleOrder.findMany).not.toHaveBeenCalled();
    expect(end).not.toHaveBeenCalled();
  });

  it('streamReportCsv 写入返回 false 时等待 drain 后再继续，并完整写出', async () => {
    commerceAccessService.resolveViewStoreId.mockResolvedValue(18);
    prismaService.saleOrder.findMany.mockResolvedValue([
      buildExportOrder(31, '100'),
    ]);
    const written: string[] = [];
    let drainReleased = false;
    const reply = {
      destroyed: false,
      writableEnded: false,
      setHeader: jest.fn(),
      write: jest.fn((chunk: string) => {
        written.push(chunk);
        return false;
      }),
      once: jest.fn((event: string, callback: () => void) => {
        if (event === 'drain') {
          // 测试环境启用了假定时器，用原生微任务触发 drain 回调模拟可写恢复
          void (async () => {
            await Promise.resolve();
            drainReleased = true;
            callback();
          })();
        }
      }),
      off: jest.fn(),
      end: jest.fn(),
    } as unknown as ServerResponse;

    await service.streamReportCsv(reply, user, {
      storeId: 18,
      period: 'today',
    });

    expect(drainReleased).toBe(true);
    expect(written.join('')).toContain('#20260514-0031');
    expect((reply as unknown as { end: jest.Mock }).end).toHaveBeenCalledTimes(
      1,
    );
  });

  it('streamReportCsv 在批次之间发生退款时，汇总与明细来自同一次扫描且金额自洽', async () => {
    commerceAccessService.resolveViewStoreId.mockResolvedValue(18);
    const TOTAL_ORDERS = 501;
    const refundedOrder = {
      ...buildExportOrder(501, '100'),
      refund: { refundedAt: new Date('2026-05-14T10:30:00.000Z') },
    };
    prismaService.saleOrder.findMany.mockImplementation(
      (args: {
        where?: {
          AND?: Array<{
            OR?: Array<{ date?: { lt?: Date }; id?: { lt?: number } }>;
          }>;
        };
        take?: number;
      }) => {
        const startId = getKeysetAfterId(args) ?? 0;
        const remaining = TOTAL_ORDERS - startId;
        const size = Math.min(args.take ?? remaining, remaining);
        return Promise.resolve(
          Array.from({ length: size }, (_, index) => {
            const id = startId + index + 1;
            return id === 501 ? refundedOrder : buildExportOrder(id, '100');
          }),
        );
      },
    );

    const { reply, written, end } = createReplyStub();
    await service.streamReportCsv(reply, user, {
      storeId: 18,
      period: 'today',
    });

    const calls = prismaService.saleOrder.findMany.mock.calls as Array<
      [
        {
          where?: {
            AND?: Array<{
              OR?: Array<{ date?: { lt?: Date }; id?: { lt?: number } }>;
            }>;
          };
        },
      ]
    >;
    // 即使第二批才看到退款，也只扫描一遍，避免汇总与明细取到两个不同时间点
    expect(calls).toHaveLength(2);
    expect(calls.map(([args]) => getKeysetAfterId(args))).toEqual([
      undefined,
      500,
    ]);

    const lines = written.join('').split('\r\n');
    const summaryHeaderIndex = lines.findIndex((line) =>
      line.startsWith('筛选周期,'),
    );
    expect(summaryHeaderIndex).toBeGreaterThanOrEqual(0);
    const summaryCells = lines[summaryHeaderIndex + 1].split(',');
    // 500 笔有效订单 × 1 元；退款单不计入汇总
    expect(summaryCells[1]).toBe('500');
    expect(summaryCells[3]).toBe('500');

    const refundedLine = lines.find((line) =>
      line.startsWith('#20260514-0501,'),
    );
    expect(refundedLine).toBeDefined();
    const refundedCells = (refundedLine as string).split(',');
    // 退款单明细金额归零，状态为已退款（与汇总排除保持一致）
    expect(refundedCells[3]).toBe('\t0');
    expect(refundedCells[11]).toBe('已退款');
    expect(end).toHaveBeenCalledTimes(1);
  });

  it('streamReportCsv 在游标锚点订单被删除后仍按 (date,id) 续扫，不漏后续订单', async () => {
    commerceAccessService.resolveViewStoreId.mockResolvedValue(18);
    const deletedAnchorId = 500;
    prismaService.saleOrder.findMany.mockImplementation(
      (args: {
        where?: {
          AND?: Array<{
            OR?: Array<{ date?: { lt?: Date }; id?: { lt?: number } }>;
          }>;
        };
        take?: number;
      }) => {
        const startId = getKeysetAfterId(args) ?? 0;
        const remaining = 501 - startId;
        const size = Math.min(args.take ?? remaining, remaining);
        const orders = Array.from({ length: size }, (_, index) => {
          const id = startId + index + 1;
          return buildExportOrder(id, '100');
        });
        // 模拟上一批末条（锚点）在下一批查询前已被删除：下一批仍基于 where keyset 返回后续订单
        if (getKeysetAfterId(args) === deletedAnchorId) {
          return Promise.resolve(
            orders.filter((order) => order.id > deletedAnchorId),
          );
        }
        return Promise.resolve(orders);
      },
    );

    const { reply, written, end } = createReplyStub();
    await service.streamReportCsv(reply, user, {
      storeId: 18,
      period: 'today',
    });

    const output = written.join('');
    // 末单 501 仍在导出中；汇总 501 单 × 1 元 = 501
    expect(output).toContain('#20260514-0501');
    const lines = output.split('\r\n');
    const headerIndex = lines.findIndex((line) => line.startsWith('筛选周期,'));
    expect(lines[headerIndex + 1].split(',')[1]).toBe('501');
    expect(end).toHaveBeenCalledTimes(1);
  });

  it('streamReportCsv 临时文件校验失败时在写响应头前抛错，不输出残缺 CSV', async () => {
    commerceAccessService.resolveViewStoreId.mockResolvedValue(18);
    prismaService.saleOrder.findMany.mockResolvedValue([
      buildExportOrder(61, '100'),
    ]);
    const fakeHandle = {
      stat: jest.fn().mockResolvedValue({ size: 1 }),
      close: jest.fn().mockResolvedValue(undefined),
      read: jest.fn(),
    };
    const openSpy = jest
      .spyOn(
        service as unknown as {
          openTempCsvReadHandle: (path: string) => Promise<unknown>;
        },
        'openTempCsvReadHandle',
      )
      .mockResolvedValue(fakeHandle);
    const { reply, written, end } = createReplyStub();
    try {
      await expect(
        service.streamReportCsv(reply, user, {
          storeId: 18,
          period: 'today',
        }),
      ).rejects.toThrow('销售记录 CSV 临时文件校验失败');
      expect(written).toHaveLength(0);
      expect(end).not.toHaveBeenCalled();
    } finally {
      openSpy.mockRestore();
    }
  });

  it('streamReportCsv 响应头发出后回读失败时中断连接而不是正常结束', async () => {
    commerceAccessService.resolveViewStoreId.mockResolvedValue(18);
    prismaService.saleOrder.findMany.mockResolvedValue([
      buildExportOrder(62, '100'),
    ]);
    const readSpy = jest
      .spyOn(salesRecordTempFile, 'readTempCsvText')
      .mockRejectedValue(new Error('disk read failed'));
    const writeLog: string[] = [];
    const destroy = jest.fn();
    const end = jest.fn();
    const reply = {
      destroyed: false,
      writableEnded: false,
      setHeader: jest.fn(),
      write: jest.fn((chunk: string) => {
        writeLog.push(chunk);
        return true;
      }),
      end,
      destroy,
    } as unknown as ServerResponse;
    try {
      await service.streamReportCsv(reply, user, {
        storeId: 18,
        period: 'today',
      });
      // 汇总头可能已发出，但必须 destroy 连接，不能 end 成完整下载
      expect(writeLog.length).toBeGreaterThan(0);
      expect(destroy).toHaveBeenCalledTimes(1);
      expect(end).not.toHaveBeenCalled();
    } finally {
      readSpy.mockRestore();
    }
  });

  it('streamReportCsv 每笔订单的订单级金额只计算一次（汇总与明细复用）', async () => {
    commerceAccessService.resolveViewStoreId.mockResolvedValue(18);
    prismaService.saleOrder.findMany.mockResolvedValue([
      buildExportOrder(41, '650'),
      buildExportOrder(42, '1300'),
    ]);
    const amountsSpy = jest.spyOn(
      salesRecordDomain,
      'resolveSalesRecordAmountsFromOrder',
    );
    try {
      const { reply } = createReplyStub();
      await service.streamReportCsv(reply, user, {
        storeId: 18,
        period: 'today',
      });
      expect(amountsSpy).toHaveBeenCalledTimes(2);
    } finally {
      amountsSpy.mockRestore();
    }
  });

  it('getReport 每笔有效订单的订单级金额只计算一次（汇总复用同一份结果）', async () => {
    commerceAccessService.resolveViewStoreId.mockResolvedValue(18);
    prismaService.saleOrder.findMany.mockResolvedValue([
      buildExportOrder(21, '650'),
      buildExportOrder(22, '1300'),
      buildExportOrder(23, '2000'),
    ]);

    const amountsSpy = jest.spyOn(
      salesRecordDomain,
      'resolveSalesRecordAmountsWithRowsFromOrder',
    );
    try {
      const report = await service.getReport(user, {
        storeId: 18,
        period: 'today',
      });
      // 3 笔有效订单各算一次；汇总不再重复调用（旧实现会调用 6 次）
      expect(amountsSpy).toHaveBeenCalledTimes(3);
      // 金额口径与逐笔金额累加保持一致：6.5 + 13 + 20 = 39.5
      expect(report.summary.totalRevenue).toBe(39.5);
      expect(report.summary.orderCount).toBe(3);
      expect(report.summary.avgOrderValue).toBe(13.17);
    } finally {
      amountsSpy.mockRestore();
    }
  });
});
