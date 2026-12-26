import type { AuthenticatedUser } from '../../purely-profit/auth/strategies/jwt.strategy';
import type { PrismaService } from '../../prisma/prisma.service';

export interface PulseMembershipPlatformMembershipServiceMock {
  listPlans: jest.Mock;
  getPlanConfig: jest.Mock;
  getCenterByStoreId: jest.Mock;
  getProfileByStoreId: jest.Mock;
  listOrdersByStoreId: jest.Mock;
  listPointsLogsByStoreId: jest.Mock;
  listBeanLogsByStoreId: jest.Mock;
  getPromoCenterByStoreId: jest.Mock;
}

/**
 * 平台会员能力服务 mock。
 *
 * `getSubAccountBenefitSnapshot` 的返回值必须**完整**覆盖真实的
 * `SubAccountBenefitSnapshot`（尤其 `featureOwned` / `previousLevel`）：
 * 缺字段会让「曾开通子账号功能」判定静默变成 false，首购锁定价等
 * 依赖该标志的分支会被悄悄跳过。
 */
export interface PulseMembershipPlatformAccessServiceMock {
  resolveViewStoreId: jest.Mock;
  ensureCanManageEmployees: jest.Mock;
  getSubAccountBenefitSnapshot: jest.Mock;
}

export interface PulseMembershipPrismaServiceMock {
  membershipPlanSetting: {
    findMany: jest.Mock;
  };
  store: {
    findMany: jest.Mock;
    findUnique: jest.Mock;
    update: jest.Mock;
    count: jest.Mock;
  };
  staff: {
    updateMany: jest.Mock;
  };
  user: {
    update: jest.Mock;
    /** 子账号设置记录：按 operatorUserId 补操作人展示名 */
    findMany: jest.Mock;
  };
  storeMembershipProfile: {
    findFirst: jest.Mock;
    findUnique: jest.Mock;
    findMany: jest.Mock;
    aggregate: jest.Mock;
    upsert: jest.Mock;
  };
  /** 门店累计指标（充值 / 营业额物化值） */
  storeMemberMetric: {
    findMany: jest.Mock;
    findUnique: jest.Mock;
    upsert: jest.Mock;
  };
  /** 平台侧会员状态（封禁） */
  pulseMemberState: {
    findMany: jest.Mock;
    findUnique: jest.Mock;
    upsert: jest.Mock;
    updateMany: jest.Mock;
  };
  storePartner: {
    findFirst: jest.Mock;
    findMany: jest.Mock;
    findUnique: jest.Mock;
    upsert: jest.Mock;
    /** 开发者账本：跨门店合伙人余额聚合 */
    aggregate: jest.Mock;
  };
  storeMembershipOrder: {
    findFirst: jest.Mock;
    findMany: jest.Mock;
    groupBy: jest.Mock;
    /** 管理端设置会员等级落订单用 */
    create: jest.Mock;
  };
  storeMembershipPromoRecord: {
    count: jest.Mock;
    groupBy: jest.Mock;
  };
  storeMembershipLockedPrice: {
    findMany: jest.Mock;
    createMany: jest.Mock;
    upsert: jest.Mock;
    deleteMany: jest.Mock;
    updateMany: jest.Mock;
  };
  /** 续费价覆盖审计：会员列表的「已调价」徽章按它判定 */
  storeMembershipPriceOverrideAudit: {
    findMany: jest.Mock;
    count: jest.Mock;
  };
  /** 子账号额度变更审计：会员详情「子账号设置记录」tab 按它判定 */
  storeSubAccountQuotaAudit: {
    findMany: jest.Mock;
    count: jest.Mock;
  };
  storeMembershipPointsLog: {
    create: jest.Mock;
    findMany: jest.Mock;
    /** 概览统计：总条数按 source 分组计数、管理员调整与今日变动各一次 count */
    count: jest.Mock;
    groupBy: jest.Mock;
    aggregate: jest.Mock;
  };
  storePartnerBeanLog: {
    create: jest.Mock;
    findMany: jest.Mock;
    /** 概览统计：按 source 分组计数，与分页切片无关 */
    groupBy: jest.Mock;
  };
  partnerWithdrawal: {
    aggregate: jest.Mock;
  };
  $executeRaw: jest.Mock;
  /** 会员列表库内分页 / 统计的原生查询 */
  $queryRaw: jest.Mock;
  $transaction: jest.Mock;
}

export interface PulseMembershipStoreContextServiceMock {
  resolveTargetStoreOrThrow: jest.Mock;
  resolveTargetStore: jest.Mock;
}

export interface PulseMembershipRedisServiceMock {
  get: jest.Mock;
  set: jest.Mock;
  del: jest.Mock;
  getClient: jest.Mock;
  getJson: jest.Mock;
  setJson: jest.Mock;
  mgetJson: jest.Mock;
  delByPattern: jest.Mock;
  setIfAbsent: jest.Mock;
}

export interface PulseMembershipCacheInvalidatorServiceMock {
  invalidatePulseDashboardHome: jest.Mock;
  invalidatePulseDashboardOverview: jest.Mock;
  invalidatePulseDashboardRevenueDetail: jest.Mock;
  invalidatePulseGrowthEarnings: jest.Mock;
  invalidatePulseGrowthAdminQueries: jest.Mock;
  invalidatePulseMembershipAdminMemberList: jest.Mock;
  invalidatePulseSessionNotification: jest.Mock;
  invalidatePulseSessionBootstrap: jest.Mock;
  invalidatePulseOnboardingStatus: jest.Mock;
  invalidatePlatformMembershipDerived: jest.Mock;
  invalidateMembershipDerived: jest.Mock;
}

export function createPlatformMembershipServiceMock(): PulseMembershipPlatformMembershipServiceMock {
  return {
    listPlans: jest.fn(),
    // 设置会员等级落订单时要取套餐名，默认给一份可用配置
    getPlanConfig: jest.fn().mockResolvedValue({
      id: 'yearly',
      name: '年度会员',
      price: 39800,
      originalPrice: 45600,
      durationMonths: 12,
      validDays: 365,
    }),
    getCenterByStoreId: jest.fn(),
    getProfileByStoreId: jest.fn(),
    listOrdersByStoreId: jest.fn(),
    listPointsLogsByStoreId: jest.fn(),
    listBeanLogsByStoreId: jest.fn(),
    getPromoCenterByStoreId: jest.fn(),
  };
}

export function createPlatformMembershipAccessServiceMock(): PulseMembershipPlatformAccessServiceMock {
  return {
    resolveViewStoreId: jest.fn(),
    ensureCanManageEmployees: jest.fn(),
    getSubAccountBenefitSnapshot: jest.fn().mockResolvedValue({
      level: 'yearly',
      eligible: true,
      quota: 2,
      quotaMax: 10,
      enabled: true,
      rawQuota: 2,
      // 默认为「已开通子账号功能」的门店：首购锁定价、档位裁剪等分支都依赖它
      featureOwned: true,
      previousLevel: 'yearly',
    }),
  };
}

export function createPrismaServiceMock(): PulseMembershipPrismaServiceMock {
  const prismaService = {
    // 套餐目录：详情快照折算「配置价 + 子账号加价 = 续费价」时读取
    membershipPlanSetting: {
      findMany: jest.fn().mockResolvedValue([
        {
          planId: 'monthly',
          planName: '月度会员',
          price: 4200,
          originalPrice: 4200,
          durationMonths: 1,
          validDays: null,
        },
        {
          planId: 'quarterly',
          planName: '季度会员',
          price: 10800,
          originalPrice: 14400,
          durationMonths: 3,
          validDays: null,
        },
        {
          planId: 'yearly',
          planName: '年度会员',
          price: 39800,
          originalPrice: 45600,
          durationMonths: 12,
          validDays: 365,
        },
        {
          planId: 'lifetime',
          planName: 'AGES会员',
          price: 59800,
          originalPrice: null,
          durationMonths: null,
          validDays: 730,
        },
      ]),
    },
    store: {
      findMany: jest.fn(),
      findUnique: jest.fn(),
      update: jest.fn(),
      count: jest.fn(),
    },
    staff: {
      updateMany: jest.fn(),
    },
    user: {
      update: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
    },
    storeMembershipProfile: {
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      findMany: jest.fn(),
      aggregate: jest.fn().mockResolvedValue({
        _sum: { totalPoints: null, availablePoints: null },
      }),
      // 必须返回带 id 的记录：设置会员等级落订单时要拿 profileId
      upsert: jest.fn().mockResolvedValue({ id: 3, storeId: 18 }),
    },
    storeMemberMetric: {
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn().mockResolvedValue(null),
      upsert: jest.fn().mockResolvedValue({}),
    },
    pulseMemberState: {
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn().mockResolvedValue(null),
      upsert: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    storePartner: {
      findFirst: jest.fn(),
      findMany: jest.fn(),
      findUnique: jest.fn(),
      upsert: jest.fn(),
      aggregate: jest.fn().mockResolvedValue({
        _sum: { beanBalance: 0, totalEarnedBeans: 0, totalWithdrawnBeans: 0 },
      }),
    },
    storeMembershipOrder: {
      findFirst: jest.fn(),
      findMany: jest.fn(),
      groupBy: jest.fn().mockResolvedValue([]),
      // 管理端设置会员等级会落一条订单（admin = 计入收入 / gift = 赠送）
      create: jest.fn().mockResolvedValue({ id: 1 }),
    },
    storeMembershipPromoRecord: {
      count: jest.fn(),
      groupBy: jest.fn(),
    },
    storeMembershipLockedPrice: {
      findMany: jest.fn().mockResolvedValue([]),
      createMany: jest.fn().mockResolvedValue({ count: 1 }),
      upsert: jest.fn().mockResolvedValue({}),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    storeMembershipPriceOverrideAudit: {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
    },
    storeSubAccountQuotaAudit: {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
    },
    storeMembershipPointsLog: {
      create: jest.fn(),
      findMany: jest.fn(),
      count: jest.fn().mockResolvedValue(0),
      groupBy: jest.fn().mockResolvedValue([]),
      aggregate: jest.fn().mockResolvedValue({
        _sum: { changeAmount: null },
      }),
    },
    storePartnerBeanLog: {
      create: jest.fn(),
      findMany: jest.fn(),
      groupBy: jest.fn().mockResolvedValue([]),
    },
    partnerWithdrawal: {
      aggregate: jest.fn().mockResolvedValue({ _sum: { beanAmount: 0 } }),
    },
    $executeRaw: jest.fn().mockResolvedValue(0),
    $queryRaw: jest.fn().mockResolvedValue([]),
    $transaction: jest.fn(),
  } satisfies PulseMembershipPrismaServiceMock;

  // 同时支持回调式事务与批量式事务（$transaction([findMany, count])）
  prismaService.$transaction.mockImplementation(
    async (
      arg: ((tx: PrismaService) => Promise<unknown>) | Array<Promise<unknown>>,
    ) =>
      typeof arg === 'function'
        ? arg(prismaService as unknown as PrismaService)
        : Promise.all(arg),
  );

  return prismaService;
}

export function createPulseStoreContextServiceMock(): PulseMembershipStoreContextServiceMock {
  return {
    resolveTargetStoreOrThrow: jest.fn(),
    resolveTargetStore: jest.fn(),
  };
}

export function createRedisServiceMock(): PulseMembershipRedisServiceMock {
  const pipeline = {
    set: jest.fn().mockReturnThis(),
    exec: jest.fn().mockResolvedValue([]),
  };
  const client = {
    mget: jest.fn(),
    set: jest.fn().mockResolvedValue('OK'),
    pipeline: jest.fn(() => pipeline),
  };

  return {
    get: jest.fn(),
    set: jest.fn(),
    del: jest.fn(),
    getClient: jest.fn(() => client),
    getJson: jest.fn().mockResolvedValue(null),
    setJson: jest.fn().mockResolvedValue(undefined),
    mgetJson: jest.fn().mockResolvedValue([]),
    delByPattern: jest.fn().mockResolvedValue(1),
    setIfAbsent: jest.fn().mockResolvedValue(true),
  };
}

export function createCacheInvalidatorServiceMock(): PulseMembershipCacheInvalidatorServiceMock {
  return {
    invalidatePulseDashboardHome: jest.fn(),
    invalidatePulseDashboardOverview: jest.fn(),
    invalidatePulseDashboardRevenueDetail: jest.fn(),
    invalidatePulseGrowthEarnings: jest.fn(),
    invalidatePulseGrowthAdminQueries: jest.fn(),
    invalidatePulseMembershipAdminMemberList: jest.fn(),
    invalidatePulseSessionNotification: jest.fn(),
    invalidatePulseSessionBootstrap: jest.fn(),
    invalidatePulseOnboardingStatus: jest.fn(),
    invalidatePlatformMembershipDerived: jest.fn(),
    invalidateMembershipDerived: jest.fn(),
  };
}

export function createConfigServiceMock() {
  return {
    get: jest.fn((key: string) => {
      if (key === 'pulse.devAccountEmails') {
        return ['dev@example.com'];
      }
      return undefined;
    }),
  };
}

export function createAuthenticatedUser(): AuthenticatedUser {
  return {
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
}
