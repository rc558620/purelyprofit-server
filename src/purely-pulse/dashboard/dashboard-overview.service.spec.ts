import { Test, TestingModule } from '@nestjs/testing';
import type { AuthenticatedUser } from '../../purely-profit/auth/strategies/jwt.strategy';
import { BusinessAnalysisService } from '../../purely-profit/dashboard/business-analysis/business-analysis.service';
import { PrismaService } from '../../prisma/prisma.service';
import { RefreshableCacheService } from '../../redis/refreshable-cache.service';
import { PulseStoreContextService } from '../pulse-store-context.service';
import { DashboardAggregatorService } from './dashboard-aggregator.service';
import { DEFAULT_DASHBOARD_OVERVIEW_PERIOD } from './dashboard.constants';
import { PulseDashboardOverviewService } from './dashboard-overview.service';

describe('PulseDashboardOverviewService', () => {
  let service: PulseDashboardOverviewService;

  const prismaService = {
    saleOrder: {
      findMany: jest.fn(),
    },
    store: {
      findMany: jest.fn(),
    },
    $queryRaw: jest.fn(),
  };

  const refreshableCache = {
    getOrLoadRefreshableJson: jest.fn(),
  };

  const dashboardAggregatorService = {
    aggregateSales: jest.fn(),
    aggregateCosts: jest.fn(),
    aggregateSalesWithCompare: jest.fn(),
    aggregateCostsWithCompare: jest.fn(),
    aggregateSalesByStore: jest.fn(),
    aggregateCostsByStore: jest.fn(),
  };

  const businessAnalysisService = {
    getAnalysisByStoreId: jest.fn(),
  };

  const pulseStoreContextService = {
    resolveTargetStoreOrThrow: jest.fn(),
  };

  const user: AuthenticatedUser = {
    id: 101,
    email: 'dev@example.com',
    phone: '13800138000',
    name: '开发者',
    createdAt: new Date('2026-05-12T00:00:00.000Z'),
    updatedAt: new Date('2026-05-13T00:00:00.000Z'),
    lastActiveAt: null,
    pulseMode: 'normal',
    isPulseDeveloper: true,
    currentMembership: null,
  };

  beforeEach(async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-05-30T12:00:00.000Z'));
    jest.clearAllMocks();
    prismaService.$queryRaw.mockResolvedValue([]);
    refreshableCache.getOrLoadRefreshableJson.mockImplementation(
      async ({ loadValue }: { loadValue: () => Promise<unknown> }) =>
        loadValue(),
    );

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PulseDashboardOverviewService,
        { provide: PrismaService, useValue: prismaService },
        { provide: RefreshableCacheService, useValue: refreshableCache },
        {
          provide: DashboardAggregatorService,
          useValue: dashboardAggregatorService,
        },
        {
          provide: PulseStoreContextService,
          useValue: pulseStoreContextService,
        },
        {
          provide: BusinessAnalysisService,
          useValue: businessAnalysisService,
        },
      ],
    }).compile();

    service = module.get<PulseDashboardOverviewService>(
      PulseDashboardOverviewService,
    );
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('getOverview 命中缓存时直接返回缓存结果', async () => {
    const cachedResponse = {
      stats: {
        profitLabel: '今日利润',
        profit: 320,
        profitChange: 12.5,
        orderLabel: '今日订单',
        orderCount: 9,
        orderChange: 30,
        revenue: 860,
        totalCost: 540,
      },
      salesTrend: {
        points: [],
      },
      meta: {
        period: 'today' as const,
        storeId: 18,
        storeCount: 1,
        startAt: Date.now() - 3600000,
        endAt: Date.now(),
        generatedAt: Date.now(),
      },
    };
    pulseStoreContextService.resolveTargetStoreOrThrow.mockResolvedValue({
      id: 18,
      name: '纯利宝南山店',
      address: '深圳市南山区',
      contactPhone: null,
      ownerId: 301,
      ownerName: '张三',
    });
    refreshableCache.getOrLoadRefreshableJson.mockResolvedValue(cachedResponse);

    await expect(service.getOverview(user, {})).resolves.toEqual(
      cachedResponse,
    );
    expect(refreshableCache.getOrLoadRefreshableJson).toHaveBeenCalledWith(
      expect.objectContaining({
        cacheKey: 'pulse:dashboard:overview:store:18:period:today',
        ttlSeconds: 20,
      }),
    );
    expect(dashboardAggregatorService.aggregateSales).not.toHaveBeenCalled();
    expect(prismaService.saleOrder.findMany).not.toHaveBeenCalled();
  });

  it('getOverview 未命中缓存时回源计算并写入缓存', async () => {
    pulseStoreContextService.resolveTargetStoreOrThrow.mockResolvedValue({
      id: 18,
      name: '纯利宝南山店',
      address: '深圳市南山区',
      contactPhone: null,
      ownerId: 301,
      ownerName: '张三',
    });
    dashboardAggregatorService.aggregateSalesWithCompare.mockResolvedValue({
      current: {
        totalRevenue: 1000,
        totalProfit: 300,
        orderCount: 12,
      },
      compare: {
        totalRevenue: 800,
        totalProfit: 200,
        orderCount: 10,
      },
    });
    dashboardAggregatorService.aggregateCostsWithCompare.mockResolvedValue({
      current: 650,
      compare: 500,
    });
    prismaService.$queryRaw.mockResolvedValue([
      {
        bucketMs: Date.parse('2026-05-30T09:00:00.000Z'),
        totalRevenue: 500,
      },
      {
        bucketMs: Date.parse('2026-05-30T18:00:00.000Z'),
        totalRevenue: 500,
      },
    ]);

    const response = await service.getOverview(user, {
      period: DEFAULT_DASHBOARD_OVERVIEW_PERIOD,
    });

    expect(response.stats).toEqual({
      profitLabel: '今日净利润 (元)',
      profit: 350,
      profitChange: 16.7,
      orderLabel: '今日订单数',
      orderCount: 12,
      orderChange: 20,
      revenue: 1000,
      totalCost: 650,
    });
    expect(refreshableCache.getOrLoadRefreshableJson).toHaveBeenCalledWith(
      expect.objectContaining({
        cacheKey: 'pulse:dashboard:overview:store:18:period:today',
        ttlSeconds: 20,
      }),
    );
    // 环比与当期在同一条 SQL 内取回，只各调用一次
    expect(
      dashboardAggregatorService.aggregateSalesWithCompare,
    ).toHaveBeenCalledTimes(1);
    expect(
      dashboardAggregatorService.aggregateCostsWithCompare,
    ).toHaveBeenCalledTimes(1);
  });

  it('getAnalysis 会把子账号标识透传给经营分析，避免被会员历史窗口裁剪', async () => {
    pulseStoreContextService.resolveTargetStoreOrThrow.mockResolvedValue({
      id: 18,
      name: '纯利宝南山店',
      address: '深圳市南山区',
      contactPhone: null,
      ownerId: 301,
      ownerName: '张三',
    });
    businessAnalysisService.getAnalysisByStoreId.mockResolvedValue({
      heroSummary: {},
      dailyTrend: [],
      categoryShares: [],
      costRateItems: [],
      rankProducts: [],
    });

    const subAccountUser: AuthenticatedUser = {
      ...user,
      currentMembership: {
        staffId: 9,
        storeId: 18,
        role: 'staff',
        permissions: ['report:view'],
        isActive: true,
        subjectType: 'sub_account',
        linkedEmployeeId: 5,
        subAccountId: 77,
        subAccountRole: 'manager',
        subAccountStatus: 'active',
        subAccountAssigned: true,
        canAccessHome: true,
        canUseHandover: false,
      },
    };

    await service.getAnalysis(subAccountUser, { period: 'month' });
    expect(businessAnalysisService.getAnalysisByStoreId).toHaveBeenCalledWith(
      18,
      expect.objectContaining({ period: 'month', storeId: 18 }),
      true,
    );

    await service.getAnalysis(user, { period: 'month' });
    expect(
      businessAnalysisService.getAnalysisByStoreId,
    ).toHaveBeenLastCalledWith(
      18,
      expect.objectContaining({ period: 'month', storeId: 18 }),
      false,
    );
  });
});
