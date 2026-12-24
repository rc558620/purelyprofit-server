import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';

// 邀请二维码由 qrcode 库本地生成 PNG，测试中 mock 掉以稳定速度与输出
jest.mock('qrcode', () => ({
  toDataURL: jest.fn(() => 'data:image/png;base64,QR_IMAGE'),
}));
import { ClubMemberLevelsService } from '../../purely-club/member/member-levels/club-member-levels.service';
import { ClubMemberProfileService } from '../../purely-club/member/member-profile/club-member-profile.service';
import { PrismaService } from '../../prisma/prisma.service';
import type { AuthenticatedUser } from '../auth/strategies/jwt.strategy';
import { PlatformMembershipAccessService } from '../member/platform-membership/platform-membership-access.service';
import { CacheInvalidatorService } from '../../redis/invalidator';
import { RedisService } from '../../redis/redis.service';
import { RefreshableCacheService } from '../../redis/refreshable-cache.service';
import { MarketingAccessService } from './marketing-access.service';
import { MarketingConsumptionsService } from './marketing-consumptions.service';
import { MarketingCustomerListService } from './marketing-customer-list.service';
import { MarketingCustomerPointsService } from './marketing-customer-points.service';
import { MarketingCustomersService } from './marketing-customers.service';
import { MarketingMemberLevelSettingsService } from './marketing-member-level-settings.service';
import { MarketingMemberLevelSettingsStoreService } from './marketing-member-level-settings.store.service';
import { MarketingOverviewService } from './marketing-overview.service';
import { MarketingPointsRecordsService } from './marketing-points-records.service';
import { MarketingProductCategoriesService } from './marketing-product-categories.service';
import { MarketingProductsCateringService } from './marketing-products-catering.service';
import { MarketingProductsService } from './marketing-products.service';
import { MarketingProductsSpaceService } from './marketing-products-space.service';
import { MarketingSpacePackageService } from './marketing-space-package.service';
import { StoreBusinessCapabilityService } from '../stores/store-business-capability.service';
import { MarketingPromotionsService } from './marketing-promotions.service';
import { MarketingRechargesService } from './marketing-recharges.service';
import {
  MarketingCustomersFacadeService,
  MarketingOverviewFacadeService,
  MarketingProductsFacadeService,
  MarketingPromotionsFacadeService,
  MarketingService,
  MarketingTransactionsFacadeService,
} from './marketing.service';
import { MarketingSharedService } from './marketing-shared.service';
import { StoreInviteQrImageService } from '../stores/store-invite-qr-image.service';

export interface MarketingPrismaServiceMock {
  marketingCustomer: {
    count: jest.Mock;
    aggregate: jest.Mock;
    groupBy: jest.Mock;
    findMany: jest.Mock;
    findUnique: jest.Mock;
    create: jest.Mock;
    update: jest.Mock;
    delete: jest.Mock;
  };
  marketingRecharge: {
    aggregate: jest.Mock;
    groupBy: jest.Mock;
    count: jest.Mock;
    findMany: jest.Mock;
    create: jest.Mock;
  };
  marketingConsumption: {
    aggregate: jest.Mock;
    count: jest.Mock;
    create: jest.Mock;
    groupBy: jest.Mock;
    findMany: jest.Mock;
  };
  clubVoucherOrder: {
    aggregate: jest.Mock;
    groupBy: jest.Mock;
    findMany: jest.Mock;
  };
  marketingPromotion: {
    count: jest.Mock;
    updateMany: jest.Mock;
    findUnique: jest.Mock;
    findFirst: jest.Mock;
    create: jest.Mock;
    update: jest.Mock;
    delete: jest.Mock;
    findMany: jest.Mock;
  };
  marketingMemberLevelSetting: {
    findUnique: jest.Mock;
    upsert: jest.Mock;
  };
  marketingProductCategory: {
    count: jest.Mock;
    findMany: jest.Mock;
    findUnique: jest.Mock;
    create: jest.Mock;
    update: jest.Mock;
    delete: jest.Mock;
  };
  marketingProduct: {
    count: jest.Mock;
    findMany: jest.Mock;
    findUnique: jest.Mock;
    create: jest.Mock;
    update: jest.Mock;
    delete: jest.Mock;
  };
  store: {
    findUnique: jest.Mock;
  };
  storeWechatPayConfig: {
    findUnique: jest.Mock;
  };
  storeInviteCode: {
    findFirst: jest.Mock;
  };
  user: {
    findMany: jest.Mock;
  };
  $queryRaw: jest.Mock;
  $transaction: jest.Mock;
  $executeRaw: jest.Mock;
  $executeRawUnsafe: jest.Mock;
}

export interface MarketingAccessServiceMock {
  resolveViewStoreId: jest.Mock;
  ensureCanAccess: jest.Mock;
}

export interface MarketingPlatformMembershipAccessServiceMock {
  ensureMarketingFeatureEnabled: jest.Mock;
}

export interface MarketingClubMemberProfileServiceMock {
  getSnapshotByStoreAndPhone: jest.Mock;
}

export interface MarketingClubMemberLevelsServiceMock {
  resolveCurrentLevelConfig: jest.Mock;
}

export interface MarketingServiceTestingContext {
  service: MarketingService;
  prismaService: MarketingPrismaServiceMock;
  accessService: MarketingAccessServiceMock;
  platformMembershipAccessService: MarketingPlatformMembershipAccessServiceMock;
  clubMemberProfileService: MarketingClubMemberProfileServiceMock;
  clubMemberLevelsService: MarketingClubMemberLevelsServiceMock;
  redisService: ReturnType<typeof createRedisServiceMock>;
  refreshableCache: ReturnType<typeof createRefreshableCacheServiceMock>;
  user: AuthenticatedUser;
}

function createPrismaServiceMock(): MarketingPrismaServiceMock {
  const prismaService: MarketingPrismaServiceMock = {
    marketingCustomer: {
      count: jest.fn(),
      aggregate: jest.fn(),
      groupBy: jest.fn(),
      findMany: jest.fn(),
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    },
    marketingRecharge: {
      aggregate: jest.fn(),
      groupBy: jest.fn().mockResolvedValue([]),
      count: jest.fn(),
      findMany: jest.fn(),
      create: jest.fn(),
    },
    marketingConsumption: {
      aggregate: jest.fn(),
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn(),
      groupBy: jest.fn().mockResolvedValue([]),
      findMany: jest.fn().mockResolvedValue([]),
    },
    // 已退款团购券：默认无退款，展示口径直接取流水聚合
    clubVoucherOrder: {
      aggregate: jest.fn().mockResolvedValue({ _sum: {}, _count: { _all: 0 } }),
      groupBy: jest.fn().mockResolvedValue([]),
      findMany: jest.fn().mockResolvedValue([]),
    },
    marketingPromotion: {
      count: jest.fn(),
      updateMany: jest.fn(),
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
      findMany: jest.fn(),
    },
    marketingMemberLevelSetting: {
      findUnique: jest.fn(),
      upsert: jest.fn(),
    },
    marketingProductCategory: {
      count: jest.fn(),
      findMany: jest.fn(),
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    },
    marketingProduct: {
      count: jest.fn(),
      findMany: jest.fn(),
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    },
    store: {
      findUnique: jest.fn(),
    },
    storeWechatPayConfig: {
      findUnique: jest.fn().mockResolvedValue(null),
    },
    storeInviteCode: {
      findFirst: jest.fn().mockResolvedValue(null),
    },
    user: {
      findMany: jest.fn().mockResolvedValue([]),
    },
    $queryRaw: jest.fn(),
    $transaction: jest.fn(),
    // 营销写路径在事务内取 advisory lock / 行锁（测试环境无真实 DB，只断言调用）
    $executeRaw: jest.fn().mockResolvedValue(0),
    // 会员等级设置写入会在事务内取 advisory lock
    $executeRawUnsafe: jest.fn().mockResolvedValue(0),
  };

  // 默认让事务回调直接跑在 prisma mock 自身上（tx === prisma），
  // 这样「事务内写库」的断言仍然落在同一个 mock 上可读可断言。
  prismaService.$transaction.mockImplementation(
    async (callback: (tx: unknown) => Promise<unknown>) =>
      callback(prismaService),
  );

  return prismaService;
}

function createAccessServiceMock(): MarketingAccessServiceMock {
  return {
    resolveViewStoreId: jest.fn(),
    ensureCanAccess: jest.fn(),
  };
}

function createPlatformMembershipAccessServiceMock(): MarketingPlatformMembershipAccessServiceMock {
  return {
    ensureMarketingFeatureEnabled: jest.fn(),
  };
}

function createClubMemberProfileServiceMock(): MarketingClubMemberProfileServiceMock {
  return {
    getSnapshotByStoreAndPhone: jest.fn(),
  };
}

function createClubMemberLevelsServiceMock(): MarketingClubMemberLevelsServiceMock {
  return {
    resolveCurrentLevelConfig: jest.fn(),
  };
}

function createRedisServiceMock() {
  return {
    getOrLoadRefreshableJson: jest.fn(
      async (options: { loadValue: () => Promise<unknown> }) =>
        options.loadValue(),
    ),
    writeRefreshableJson: jest.fn().mockResolvedValue(undefined),
    delByPattern: jest.fn().mockResolvedValue(undefined),
    del: jest.fn().mockResolvedValue(undefined),
    setIfAbsent: jest.fn().mockResolvedValue(true),
    getJson: jest.fn().mockResolvedValue(null),
    setJson: jest.fn().mockResolvedValue(undefined),
    // 二维码图片缓存：默认未命中，走真实出图（qrcode 已被本文件 mock）
    get: jest.fn().mockResolvedValue(null),
    set: jest.fn().mockResolvedValue(undefined),
  };
}

function createCacheInvalidatorServiceMock() {
  return {
    invalidateMarketingOverview: jest.fn().mockResolvedValue(undefined),
    invalidateProfitDashboardHome: jest.fn().mockResolvedValue(undefined),
    invalidateMarketingCustomerDerived: jest.fn().mockResolvedValue(undefined),
    invalidateMembersDerived: jest.fn().mockResolvedValue(undefined),
  };
}

function createRefreshableCacheServiceMock() {
  return {
    getOrLoadRefreshableJson: jest.fn(
      async (options: { loadValue: () => Promise<unknown> }) =>
        options.loadValue(),
    ),
    writeRefreshableJson: jest.fn().mockResolvedValue(undefined),
  };
}

function createAuthenticatedUser(): AuthenticatedUser {
  return {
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
}

export async function createMarketingServiceTestingContext(): Promise<MarketingServiceTestingContext> {
  const prismaService = createPrismaServiceMock();
  const redisService = createRedisServiceMock();
  const accessService = createAccessServiceMock();
  const platformMembershipAccessService =
    createPlatformMembershipAccessServiceMock();
  const clubMemberProfileService = createClubMemberProfileServiceMock();
  const clubMemberLevelsService = createClubMemberLevelsServiceMock();
  const refreshableCache = createRefreshableCacheServiceMock();

  const module: TestingModule = await Test.createTestingModule({
    providers: [
      MarketingService,
      MarketingOverviewFacadeService,
      MarketingCustomersFacadeService,
      MarketingTransactionsFacadeService,
      MarketingPromotionsFacadeService,
      MarketingProductsFacadeService,
      MarketingSharedService,
      MarketingMemberLevelSettingsService,
      MarketingMemberLevelSettingsStoreService,
      MarketingOverviewService,
      MarketingCustomersService,
      MarketingCustomerListService,
      MarketingCustomerPointsService,
      MarketingRechargesService,
      MarketingPointsRecordsService,
      MarketingConsumptionsService,
      MarketingPromotionsService,
      MarketingProductCategoriesService,
      MarketingProductsService,
      StoreInviteQrImageService,
      { provide: PrismaService, useValue: prismaService },
      { provide: RedisService, useValue: redisService },
      {
        provide: CacheInvalidatorService,
        useValue: createCacheInvalidatorServiceMock(),
      },
      {
        provide: RefreshableCacheService,
        useValue: refreshableCache,
      },
      { provide: MarketingAccessService, useValue: accessService },
      {
        provide: PlatformMembershipAccessService,
        useValue: platformMembershipAccessService,
      },
      {
        provide: ClubMemberProfileService,
        useValue: clubMemberProfileService,
      },
      {
        provide: ClubMemberLevelsService,
        useValue: clubMemberLevelsService,
      },
      {
        // 既有通用营销用例基于非餐饮门店：业态能力固定返回 general
        provide: StoreBusinessCapabilityService,
        useValue: {
          getCapabilitiesByStoreId: jest.fn().mockResolvedValue({
            businessMode: 'general',
            isCateringStore: false,
            isGeneralStore: true,
            canUseScanOrdering: false,
            canManageScanOrderingMenu: false,
            canUseSpaceManagement: true,
            canUseMarketingProductListing: true,
            canUseSelfOrdering: true,
            canUseMemberCare: false,
          }),
        },
      },
      {
        provide: MarketingProductsCateringService,
        useValue: {
          createCateringProduct: jest.fn(),
          updateCateringProduct: jest.fn(),
          assertCateringProductListable: jest.fn().mockResolvedValue(undefined),
        },
      },
      {
        provide: MarketingSpacePackageService,
        useValue: {
          getSpacePackageOptions: jest.fn(),
          quoteSpacePackage: jest.fn(),
          assertSpaceProductListable: jest.fn().mockResolvedValue(undefined),
        },
      },
      {
        provide: MarketingProductsSpaceService,
        useValue: {
          createSpaceProduct: jest.fn(),
          updateSpaceProduct: jest.fn(),
          assertSpaceProductListable: jest.fn().mockResolvedValue(undefined),
        },
      },
      {
        provide: ConfigService,
        useValue: {
          get: <T>(_key: string, _defaultValue?: T) => _defaultValue ?? 100,
        },
      },
    ],
  }).compile();

  return {
    service: module.get<MarketingService>(MarketingService),
    prismaService,
    redisService,
    refreshableCache,
    accessService,
    platformMembershipAccessService,
    clubMemberProfileService,
    clubMemberLevelsService,
    user: createAuthenticatedUser(),
  };
}
