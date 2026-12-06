import { createFinanceCacheInvalidatorRegistry } from './cache-invalidator-finance.providers';
import { createMembershipCacheInvalidatorRegistry } from './cache-invalidator-membership.providers';
import { createProfitReadCacheInvalidatorRegistry } from './cache-invalidator-profit-read.providers';
import { createPulseCacheInvalidatorRegistry } from './cache-invalidator-pulse.providers';
import {
  buildBusinessAnalysisPattern,
  buildMembersListPattern,
  buildMarketingOverviewCacheKey,
  buildProfitDashboardHomePattern,
  buildSpaceQrImagePattern,
  buildSpacesDashboardPattern,
  buildSpacesDashboardStatsCacheKey,
  buildSpacesListPattern,
} from './cache-keys';
import {
  buildFinanceAccountsPattern,
  buildFinanceOverviewPattern,
} from '../purely-profit/finance/finance.cache-keys';
import {
  buildPulseDashboardHomeVersionKey,
  buildPulseDashboardOverviewVersionKey,
  buildPulseMembershipAdminMemberListVersionKey,
  buildPulseSessionNotificationCacheKey,
} from '../purely-pulse/pulse.cache-keys';

type RedisServiceMock = {
  del: jest.Mock<Promise<void>, [string]>;
  delByPattern: jest.Mock<Promise<number>, [string]>;
  delByPatterns: jest.Mock<Promise<number>, [string[]]>;
  incr: jest.Mock<Promise<number>, [string]>;
};

function createRedisServiceMock(): RedisServiceMock {
  return {
    del: jest.fn((_key: string) => {
      void _key;
      return Promise.resolve();
    }),
    delByPattern: jest.fn((_pattern: string) => {
      void _pattern;
      return Promise.resolve(1);
    }),
    delByPatterns: jest.fn((_patterns: string[]) => {
      void _patterns;
      return Promise.resolve(1);
    }),
    incr: jest.fn((_key: string) => {
      void _key;
      return Promise.resolve(1);
    }),
  };
}

describe('cache invalidator registries', () => {
  it('profitRead registry 会组装所有商家读侧 invalidator', async () => {
    const redisService = createRedisServiceMock();
    const registry = createProfitReadCacheInvalidatorRegistry({ redisService });

    expect(Object.keys(registry).sort()).toEqual([
      'invalidateBusinessAnalysis',
      'invalidateCostsCaches',
      'invalidateMarketingCustomerDerived',
      'invalidateMarketingOverview',
      'invalidateProfitDashboardHome',
      'invalidateProfitDetail',
      'invalidateSalesReadCaches',
      'invalidateSpaceQrImageCache',
      'invalidateSpacesReadCaches',
    ]);

    await registry.invalidateProfitDashboardHome(18);
    await registry.invalidateBusinessAnalysis(18);
    await registry.invalidateMarketingOverview(18);
    await registry.invalidateSpacesReadCaches(18);
    await registry.invalidateSpaceQrImageCache(7);

    expect(redisService.delByPatterns).toHaveBeenCalledWith(
      expect.arrayContaining([buildProfitDashboardHomePattern(18)]),
    );
    expect(redisService.delByPattern).toHaveBeenCalledWith(
      buildBusinessAnalysisPattern(18),
    );
    expect(redisService.delByPattern).toHaveBeenCalledWith(
      buildSpacesDashboardPattern(18),
    );
    expect(redisService.delByPattern).toHaveBeenCalledWith(
      buildSpacesListPattern(18),
    );
    // 二维码图片产物按空间维度失效，不能退化成门店维度（会误删同店其他空间）
    expect(redisService.delByPattern).toHaveBeenCalledWith(
      buildSpaceQrImagePattern(7),
    );
    expect(redisService.del).toHaveBeenCalledWith(
      buildMarketingOverviewCacheKey(18),
    );
    // 看板统计轻量缓存独立分键，写路径必须精确失效（不能只删主看板）
    expect(redisService.del).toHaveBeenCalledWith(
      buildSpacesDashboardStatsCacheKey(18),
    );
  });

  it('membership registry 会组装会员域 invalidator', async () => {
    const redisService = createRedisServiceMock();
    const registry = createMembershipCacheInvalidatorRegistry({ redisService });

    expect(Object.keys(registry).sort()).toEqual([
      'invalidateMembersDerived',
      'invalidatePlatformMembershipDerived',
      'invalidateWithdrawalsDerived',
    ]);

    await registry.invalidateMembersDerived(18);

    expect(redisService.delByPatterns).toHaveBeenCalledWith(
      expect.arrayContaining([buildMembersListPattern(18)]),
    );
  });

  it('finance registry 会组装财务域 invalidator', async () => {
    const redisService = createRedisServiceMock();
    const registry = createFinanceCacheInvalidatorRegistry({ redisService });

    expect(Object.keys(registry).sort()).toEqual([
      'invalidateFinanceAccounts',
      'invalidateFinanceCashFlow',
      'invalidateFinanceOverview',
      'invalidateFinanceReconciliations',
      'invalidateFinanceReport',
    ]);

    await registry.invalidateFinanceOverview(18);
    await registry.invalidateFinanceAccounts(18);

    expect(redisService.delByPattern).toHaveBeenCalledWith(
      buildFinanceOverviewPattern(18),
    );
    expect(redisService.delByPattern).toHaveBeenCalledWith(
      buildFinanceAccountsPattern(18),
    );
  });

  it('pulse registry 会组装 pulse 域 invalidator', async () => {
    const redisService = createRedisServiceMock();
    const registry = createPulseCacheInvalidatorRegistry({ redisService });

    expect(Object.keys(registry).sort()).toEqual([
      'invalidatePulseDashboardHome',
      'invalidatePulseDashboardOverview',
      'invalidatePulseDashboardRevenueDetail',
      'invalidatePulseGrowthAdminQueries',
      'invalidatePulseGrowthEarnings',
      'invalidatePulseMembershipAdminMemberList',
      'invalidatePulseOnboardingStatus',
      'invalidatePulseOnboardingStatusByUser',
      'invalidatePulseSessionBootstrap',
      'invalidatePulseSessionBootstrapByUser',
      'invalidatePulseSessionNotification',
    ]);

    await registry.invalidatePulseDashboardHome();
    await registry.invalidatePulseDashboardOverview(18);
    await registry.invalidatePulseSessionNotification(18);
    await registry.invalidatePulseMembershipAdminMemberList();

    expect(redisService.incr).toHaveBeenCalledWith(
      buildPulseDashboardHomeVersionKey(),
    );
    expect(redisService.incr).toHaveBeenCalledWith(
      buildPulseDashboardOverviewVersionKey(18),
    );
    expect(redisService.incr).toHaveBeenCalledWith(
      buildPulseMembershipAdminMemberListVersionKey(),
    );
    expect(redisService.del).toHaveBeenCalledWith(
      buildPulseSessionNotificationCacheKey(18),
    );
  });
});
