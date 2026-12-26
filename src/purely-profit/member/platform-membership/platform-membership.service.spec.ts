import { ConflictException, ForbiddenException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import { PrismaService } from '../../../prisma/prisma.service';
import { aNonNegativeNumber, aValidDate } from '../../../spec-matchers';
import { CacheInvalidatorService } from '../../../redis/invalidator';
import { RedisLockService } from '../../../redis/redis-lock.service';
import { RefreshableCacheService } from '../../../redis/refreshable-cache.service';
import { PlatformMembershipLedgerService } from './platform-membership-ledger.service';
import { PlatformMembershipOrderService } from './platform-membership-order.service';
import { PlatformMembershipPromoService } from './platform-membership-promo.service';
import { PlatformMembershipPromoBackfillService } from './platform-membership-promo-backfill.service';
import { PlatformMembershipPromoBeanReconciliationService } from './platform-membership-promo-bean-reconciliation.service';
import { PlatformMembershipPartnerService } from './platform-membership-partner.service';
import { PlatformMembershipReadService } from './platform-membership-read.service';
import { PlatformMembershipService } from './platform-membership.service';
import type { PurchaseMembershipResult } from './platform-membership-order.service';
import { PlatformMembershipActivationService } from './platform-membership-activation.service';
import { PlatformMembershipPaymentService } from './platform-membership-payment.service';
import { PlatformMembershipPaymentPurchaseService } from './platform-membership-payment-purchase.service';
import { PlatformMembershipPaymentActivationService } from './platform-membership-payment-activation.service';
import { PlatformMembershipPaymentRecoveryService } from './platform-membership-payment-recovery.service';
import { PlatformPaymentOrderService } from '../../payments/platform-payment-order.service';
import { PlatformPaymentQrCodeService } from '../../payments/platform-payment-qrcode.service';
import { PlatformWechatNativeService } from '../../payments/platform-wechat-native.service';
import { ProfitPaymentModeService } from '../../payments/profit-payment-mode.service';
import type { PurchasePlatformMembershipOrderDto } from './dto/platform-membership-query.dto';
import { buildMembershipCapabilities } from './platform-membership-access.shared';
import { MembershipRenewalService } from './membership-renewal.service';
import { PlatformMembershipAccessService } from './platform-membership-access.service';
import { StoreMembershipLockedPriceService } from './store-membership-locked-price.service';
import { StoreSubAccountService } from './store-sub-account.service';
import { NewCustomerQuotaService } from '../new-customer-quota/new-customer-quota.service';
import { createNewCustomerQuotaServiceMock } from '../new-customer-quota/new-customer-quota.spec-helpers';
import { SUB_ACCOUNT_PLAN_BLOCKED_MESSAGE } from './membership-renewal-policy.shared';

describe('PlatformMembershipService', () => {
  let service: PlatformMembershipService;
  let promoService: PlatformMembershipPromoService;

  const prismaService = {
    store: {
      findFirst: jest.fn(),
    },
    storePartner: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      updateMany: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      upsert: jest.fn(),
      deleteMany: jest.fn(),
    },
    storePartnerApplication: {
      findMany: jest.fn(),
      findUnique: jest.fn(),
      create: jest.fn(),
      updateMany: jest.fn(),
      deleteMany: jest.fn(),
    },
    storePartnerApplicationNote: {
      create: jest.fn(),
    },
    storePartnerBeanLog: {
      create: jest.fn(),
      createMany: jest.fn(),
      findMany: jest.fn(),
    },
    storeMembershipProfile: {
      upsert: jest.fn(),
      update: jest.fn(),
      findUnique: jest.fn(),
      findFirst: jest.fn(),
    },
    membershipPlanSetting: {
      findMany: jest.fn(),
      upsert: jest.fn(),
    },
    /** 会员累计指标：会员激活写单后同步物化 */
    storeMemberMetric: {
      upsert: jest.fn().mockResolvedValue({}),
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn().mockResolvedValue(null),
    },
    storeMembershipOrder: {
      count: jest.fn(),
      findMany: jest.fn(),
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      create: jest.fn(),
      aggregate: jest.fn(),
      updateMany: jest.fn(),
    },
    storeMembershipPointsLog: {
      create: jest.fn(),
      findMany: jest.fn(),
    },
    storeMembershipPromoRecord: {
      findMany: jest.fn(),
    },
    storeMembershipLockedPrice: {
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn().mockResolvedValue(null),
      createMany: jest.fn().mockResolvedValue({ count: 1 }),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    storeInviteCode: {
      findFirst: jest.fn(),
    },
    $transaction: jest.fn(),
  };

  const configService = {
    get: jest.fn(),
  };

  const cacheInvalidatorService = {
    invalidatePulseDashboardHome: jest.fn(),
    invalidateMembershipDerived: jest.fn(),
  };

  const storeSubAccountService = {
    provisionQuotaFromDealSnapshot: jest.fn().mockResolvedValue(false),
  };

  const refreshableCache = {
    getOrLoadRefreshableJson: jest.fn(),
    getJson: jest.fn(),
    setJson: jest.fn(),
    mgetJson: jest.fn(),
    delByPattern: jest.fn(),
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

  const expectAgesPurchaseKeepsMaskedPlan = async ({
    planId,
    planName,
    durationDays,
    orderId,
    amount,
    paymentOrderId,
    bonusPoints,
  }: {
    planId: 'monthly' | 'quarterly' | 'yearly';
    planName: string;
    durationDays: number;
    orderId: number;
    amount: number;
    paymentOrderId: string;
    bonusPoints: number;
  }) => {
    const agesStartAt = new Date('2099-01-01T00:00:00.000Z');
    const nextAgesStartAt = new Date(
      agesStartAt.getTime() + durationDays * 24 * 60 * 60 * 1000,
    );
    const nextDisplayExpiry = new Date(
      agesStartAt.getTime() + (730 + durationDays) * 24 * 60 * 60 * 1000,
    );
    const createdAt = new Date('2099-02-01T00:00:00.000Z');

    prismaService.store.findFirst.mockResolvedValue({ id: 18 });
    prismaService.storeMembershipProfile.upsert.mockResolvedValue({
      id: 3,
      storeId: 18,
      currentPlanId: 'yearly',
      startsAt: agesStartAt,
      expiresAt: null,
      totalPoints: 0,
      availablePoints: 0,
    });
    prismaService.storePartner.findUnique.mockResolvedValue(null);
    prismaService.storeMembershipProfile.update.mockResolvedValue({
      id: 3,
      storeId: 18,
      currentPlanId: 'yearly',
      startsAt: nextAgesStartAt,
      expiresAt: null,
      totalPoints: bonusPoints,
      availablePoints: bonusPoints,
    });
    prismaService.storeMembershipOrder.create.mockResolvedValue({
      id: orderId,
      planId,
      planName,
      amount,
      pointsUsed: 0,
      beansUsed: 0,
      status: 'paid',
      paymentChannel: 'wechat',
      paymentOrderId,
      createdAt,
    });
    prismaService.storeMembershipOrder.findMany.mockResolvedValue([
      {
        id: orderId,
        planId,
        planName,
        amount,
        pointsUsed: 0,
        beansUsed: 0,
        status: 'paid',
        paymentChannel: 'wechat',
        paymentOrderId,
        createdAt,
      },
    ]);

    const result = await purchaseOrder(user, { planId });

    expect(prismaService.storeMembershipProfile.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          currentPlanId: 'yearly',
          startsAt: nextAgesStartAt,
          expiresAt: null,
          // 积分按相对增量写入，避免并发生效互相覆盖
          totalPoints: { increment: bonusPoints },
          availablePoints: { increment: bonusPoints },
        }),
      }),
    );
    expect(result.profile.memberInfo).toMatchObject({
      isActive: true,
      planId: 'yearly',
      displayPlanName: 'AGES会员',
      expiredAt: nextDisplayExpiry.getTime(),
      totalPoints: bonusPoints,
      availablePoints: bonusPoints,
    });
    expect(result.order.planId).toBe(planId);
  };

  // 统一在每个用例结束后恢复真实计时器：用例内的 useFakeTimers 一旦泄漏，
  // 后续依赖真实时钟（比较 expiresAt / now）的用例会静默失真
  afterEach(() => {
    jest.useRealTimers();
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    // 默认没有被待支付订单占用的积分 / 纯利豆
    prismaService.storeMembershipOrder.aggregate.mockResolvedValue({
      _sum: { pointsUsed: 0, beansUsed: 0 },
    });
    prismaService.storeMembershipOrder.updateMany.mockResolvedValue({
      count: 0,
    });
    // 默认档案：未开通子账号功能 → 续费按配置价，不命中首购锁定价
    prismaService.storeMembershipProfile.findUnique.mockResolvedValue({
      currentPlanId: null,
      startsAt: null,
      expiresAt: null,
      subAccountQuota: 0,
      pulseSubAccountQuota: null,
    });
    prismaService.storePartner.findFirst.mockImplementation(
      (...args: unknown[]) => prismaService.storePartner.findUnique(...args),
    );
    prismaService.storePartner.findMany.mockImplementation(async () => {
      const partner = await prismaService.storePartner.findFirst();
      return partner ? [partner] : [];
    });
    prismaService.storePartnerApplication.findMany.mockResolvedValue([]);
    prismaService.storePartnerApplicationNote.create.mockResolvedValue({
      id: 1,
    });
    prismaService.storePartner.upsert.mockResolvedValue({ id: 11 });
    prismaService.storeMembershipOrder.findMany.mockResolvedValue([]);
    prismaService.storeMembershipOrder.count.mockResolvedValue(0);
    configService.get.mockImplementation((key: string) => {
      const configMap: Record<string, number> = {
        'app.defaultPageSize': 20,
        'app.maxPageSize': 100,
      };
      return configMap[key];
    });
    refreshableCache.getOrLoadRefreshableJson.mockImplementation(
      async ({ loadValue }: { loadValue: () => Promise<unknown> }) =>
        loadValue(),
    );
    prismaService.membershipPlanSetting.findMany.mockResolvedValue([
      {
        planId: 'monthly',
        planName: '月度会员',
        price: 4200,
        originalPrice: 10800,
        durationMonths: 1,
        validDays: null,
        updatedAt: new Date('2026-05-21T00:00:00.000Z'),
      },
      {
        planId: 'quarterly',
        planName: '季度会员',
        price: 10800,
        originalPrice: 29800,
        durationMonths: 3,
        validDays: null,
        updatedAt: new Date('2026-05-21T00:00:01.000Z'),
      },
      {
        planId: 'yearly',
        planName: '年度会员',
        price: 39800,
        originalPrice: 99800,
        durationMonths: 12,
        validDays: null,
        updatedAt: new Date('2026-05-21T00:00:02.000Z'),
      },
      {
        planId: 'lifetime',
        planName: '永久会员',
        price: 39800,
        originalPrice: null,
        durationMonths: null,
        validDays: 730,
        updatedAt: new Date('2026-05-21T00:00:03.000Z'),
      },
    ]);
    prismaService.storeInviteCode.findFirst.mockResolvedValue({
      code: 'TEST1234',
    });
    prismaService.$transaction.mockImplementation(
      async (
        callback: (transactionClient: typeof prismaService) => Promise<unknown>,
      ) => callback(prismaService),
    );

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PlatformMembershipService,
        PlatformMembershipReadService,
        PlatformMembershipLedgerService,
        PlatformMembershipPartnerService,
        PlatformMembershipOrderService,
        PlatformMembershipActivationService,
        PlatformMembershipPaymentService,
        // 支付门面按阶段拆分为子服务，装配时需一并注册
        PlatformMembershipPaymentPurchaseService,
        PlatformMembershipPaymentActivationService,
        PlatformMembershipPaymentRecoveryService,
        PlatformMembershipPromoService,
        PlatformMembershipPromoBackfillService,
        PlatformMembershipPromoBeanReconciliationService,
        PlatformMembershipAccessService,
        StoreMembershipLockedPriceService,
        MembershipRenewalService,
        { provide: StoreSubAccountService, useValue: storeSubAccountService },
        { provide: PrismaService, useValue: prismaService },
        { provide: ConfigService, useValue: configService },
        {
          // 支付模式固定为「测试模式」：本文件的用例都验证「下单即生效」的历史行为
          provide: ProfitPaymentModeService,
          useValue: {
            isSkipPaymentAllowed: jest.fn(() => Promise.resolve(true)),
          },
        },
        {
          // 支付单只做记账，不牵扯微信下单：用桩隔离，保持用例聚焦会员权益
          provide: PlatformPaymentOrderService,
          useValue: {
            createOrder: jest.fn(() =>
              Promise.resolve({
                orderNo: 'PM20260101000000ABCD',
                bizType: 'membership',
                bizOrderId: null,
                storeId: 7,
                amountFen: 0,
                payMode: 'test',
                status: 'pending',
                codeUrl: null,
                expiresAt: new Date('2026-01-01T00:15:00.000Z'),
              }),
            ),
            markPaid: jest.fn(() => Promise.resolve(true)),
            markFailed: jest.fn(() => Promise.resolve(undefined)),
          },
        },
        {
          provide: PlatformWechatNativeService,
          useValue: { createNativeOrder: jest.fn() },
        },
        {
          provide: PlatformPaymentQrCodeService,
          useValue: {
            renderPaymentQrCode: jest.fn(() =>
              Promise.resolve('data:image/png;base64,MOCK'),
            ),
          },
        },
        { provide: RefreshableCacheService, useValue: refreshableCache },
        {
          provide: CacheInvalidatorService,
          useValue: cacheInvalidatorService,
        },
        {
          provide: NewCustomerQuotaService,
          useValue: createNewCustomerQuotaServiceMock(),
        },
        {
          // 启动对账依赖分布式锁（多实例互斥），测试中直接放行
          provide: RedisLockService,
          useValue: {
            acquireLock: jest.fn().mockResolvedValue({
              resource: 'promo:bean-reconciliation',
              token: 'test-token',
              key: 'distributed-lock:promo:bean-reconciliation',
            }),
            releaseLock: jest.fn().mockResolvedValue(undefined),
          },
        },
      ],
    }).compile();

    service = module.get<PlatformMembershipService>(PlatformMembershipService);
    promoService = module.get<PlatformMembershipPromoService>(
      PlatformMembershipPromoService,
    );
  });

  /**
   * 收窄到「测试模式」的购买结果。
   *
   * 购买接口现在按支付模式返回判别联合：真实模式只回支付信息（无 order / profile）。
   * 本文件里的用例都跑在测试模式（权益当场生效），统一在这里收窄，
   * 避免每个用例都写一遍类型断言。
   */
  const purchaseOrder = async (
    user: AuthenticatedUser,
    dto: PurchasePlatformMembershipOrderDto,
  ): Promise<Extract<PurchaseMembershipResult, { mode: 'test' }>> =>
    (await service.purchaseOrder(user, dto)) as Extract<
      PurchaseMembershipResult,
      { mode: 'test' }
    >;

  it.each([
    'getCenter',
    'getProfile',
    'listOrders',
    'purchaseOrder',
    'listPointsLogs',
    'listBeanLogs',
    'getPromoCenter',
    'getPromotionDetailCompat',
    'getPartnerProfile',
    'applyPartner',
    'markPartnerApplicationReviewing',
    'approvePartnerApplication',
    'rejectPartnerApplication',
    'cancelPartnerApplication',
    'addPartnerFollowUpNote',
  ] as const)(
    '子账号访问会员中心 service %s 时仍会被拒绝',
    async (methodName) => {
      const subAccountUser: AuthenticatedUser = {
        ...user,
        currentMembership: {
          ...user.currentMembership!,
          subjectType: 'sub_account',
          role: 'staff',
          permissions: ['partner:view'],
          subAccountId: 3,
          subAccountRole: 'manager',
          subAccountStatus: 'active',
          subAccountAssigned: true,
          linkedEmployeeId: 12,
        },
      };

      const invocations: Record<string, () => Promise<unknown>> = {
        getCenter: () => service.getCenter(subAccountUser),
        getProfile: () => service.getProfile(subAccountUser),
        listOrders: () => service.listOrders(subAccountUser),
        purchaseOrder: () =>
          purchaseOrder(subAccountUser, { planId: 'monthly' }),
        listPointsLogs: () => service.listPointsLogs(subAccountUser),
        listBeanLogs: () => service.listBeanLogs(subAccountUser),
        getPromoCenter: () => service.getPromoCenter(subAccountUser),
        getPromotionDetailCompat: () =>
          service.getPromotionDetailCompat(subAccountUser, {}),
        getPartnerProfile: () => service.getPartnerProfile(subAccountUser),
        applyPartner: () =>
          service.applyPartner(subAccountUser, {
            name: '测试合伙人',
            phone: '13800138000',
            idCard: '440301199001011234',
            paymentMethod: 'wechat',
            paymentAccount: 'wx_partner_test',
            region: ['北京市', '北京市', '朝阳区'],
            intention: 'resource',
            applyReason: '测试申请',
          }),
        markPartnerApplicationReviewing: () =>
          service.markPartnerApplicationReviewing(subAccountUser, 1),
        approvePartnerApplication: () =>
          service.approvePartnerApplication(subAccountUser, 1),
        rejectPartnerApplication: () =>
          service.rejectPartnerApplication(subAccountUser, 1, {
            reason: '资料不完整',
          }),
        cancelPartnerApplication: () =>
          service.cancelPartnerApplication(subAccountUser, 1),
        addPartnerFollowUpNote: () =>
          service.addPartnerFollowUpNote(subAccountUser, 1, {
            content: '补充回访记录',
          }),
      };

      await expect(invocations[methodName]()).rejects.toThrow(
        '子账号无权访问平台会员中心',
      );
    },
  );

  it('listPlans 返回和前端一致的套餐配置', async () => {
    await expect(service.listPlans()).resolves.toEqual([
      {
        id: 'monthly',
        name: '月度会员',
        price: 4200,
        originalPrice: 10800,
        durationMonths: 1,
        validDays: null,
        // 角标由「划线价 − 实付价」算出：10800 - 4200 = 6600 分 → 省66元
        badge: '省66元',
        monthlyPrice: 4200,
      },
      {
        id: 'quarterly',
        name: '季度会员',
        price: 10800,
        originalPrice: 29800,
        durationMonths: 3,
        validDays: null,
        // 29800 - 10800 = 19000 分 → 省190元
        badge: '省190元',
        monthlyPrice: 3600,
      },
      {
        id: 'yearly',
        name: '年度会员',
        price: 39800,
        originalPrice: 99800,
        durationMonths: 12,
        validDays: null,
        // 99800 - 39800 = 60000 分 → 省600元（不再是写死的「超划算」）
        badge: '省600元',
        // 主推位在年度：月均价最低、赠积分最多，季度的「省190元」已不足以撑推荐位
        recommended: true,
        monthlyPrice: 3316,
      },
      {
        id: 'lifetime',
        name: 'AGES会员',
        price: 39800,
        originalPrice: null,
        durationMonths: null,
        validDays: 730,
      },
    ]);
  });

  it('listPlanRules 返回前端套餐对比表所需规则', () => {
    expect(service.listPlanRules()).toEqual({
      rows: [
        {
          key: 'category_limit',
          name: '商品分类',
          free: '最多 1 个',
          monthly: '最多 20 个',
          quarterly: '最多 50 个',
          yearly: '最多 100 个',
        },
        {
          key: 'product_limit',
          name: '商品录入',
          free: '最多 3 个',
          monthly: '最多 30 个',
          quarterly: '最多 100 个',
          yearly: '最多 300 个',
        },
        {
          key: 'staff_limit',
          name: '员工管理',
          free: '0 人',
          monthly: '最多 5 人',
          quarterly: '最多 10 人',
          yearly: '最多 100 人',
        },
        {
          key: 'history_range',
          name: '历史数据',
          free: '近 7 天',
          monthly: '不限时段',
          quarterly: '不限时段',
          yearly: '不限时段',
        },
        {
          key: 'report_center',
          name: '报表中心',
          free: '不可用',
          monthly: '可用',
          quarterly: '可用',
          yearly: '可用',
        },
        {
          key: 'bonus_points',
          name: '赠送积分',
          free: '0 分',
          monthly: '0 分',
          quarterly: '赠 300 分',
          yearly: '赠 1500 分',
        },
        {
          key: 'finance_access',
          name: '财务管理',
          free: '不可用',
          monthly: '可用',
          quarterly: '可用',
          yearly: '可用',
        },
        {
          key: 'marketing_access',
          name: '营销中心',
          free: '不可用',
          monthly: '可用',
          quarterly: '可用',
          yearly: '可用',
        },
        {
          key: 'space_limit',
          name: '空间管理',
          free: '最多 1 个',
          monthly: '最多 20 个',
          quarterly: '最多 30 个',
          yearly: '最多 100 个',
        },
        {
          key: 'handover',
          name: '员工交班',
          free: '不可用',
          monthly: '可用',
          quarterly: '可用',
          yearly: '可用',
        },
      ],
    });
  });

  it('新客额度功能开启时 listPlanRules 追加用户额度行', () => {
    configService.get.mockImplementation((key: string) =>
      key === 'newCustomerQuota.enabled' ? true : undefined,
    );

    const rules = service.listPlanRules();
    expect(rules.rows).toContainEqual({
      key: 'new_customer_quota',
      name: '用户额度',
      free: '0 位',
      monthly: '50 位新客',
      quarterly: '100 位新客',
      yearly: '300 位新客',
    });
  });

  it('getCenter 返回首页所需聚合字段', async () => {
    prismaService.storeMembershipProfile.upsert.mockResolvedValue({
      id: 3,
      storeId: 18,
      currentPlanId: 'quarterly',
      startsAt: new Date('2026-05-01T00:00:00.000Z'),
      expiresAt: new Date('2099-05-01T00:00:00.000Z'),
      totalPoints: 188,
      availablePoints: 88,
    });
    prismaService.storePartner.findUnique.mockResolvedValue({
      id: 11,
      status: 'approved',
      name: '王建国',
      phone: '13800138000',
      idCard: '44030119900101123X',
      region: ['广东省', '深圳市', '南山区'],
      intention: 'resource',
      applyReason: '有行业资源',
      paymentAccountType: 'wechat',
      paymentAccountNo: 'wx_test',
      paymentAccountName: '王建国',
      beanBalance: 25,
      totalEarnedBeans: 60,
      totalWithdrawnBeans: 10,
      joinedAt: new Date('2026-05-02T00:00:00.000Z'),
      reviewedAt: new Date('2026-05-02T00:00:00.000Z'),
      createdAt: new Date('2026-05-01T00:00:00.000Z'),
    });
    prismaService.storeMembershipOrder.findMany.mockResolvedValue([
      {
        id: 21,
        planId: 'monthly',
        planName: '月度会员',
        amount: 3800,
        pointsUsed: 0,
        beansUsed: 0,
        status: 'paid',
        paymentChannel: 'wechat',
        paymentOrderId: 'WX180010',
        createdAt: new Date('2026-04-01T00:00:00.000Z'),
      },
      {
        id: 22,
        planId: 'quarterly',
        planName: '季度会员',
        amount: 9900,
        pointsUsed: 0,
        beansUsed: 0,
        status: 'paid',
        paymentChannel: 'wechat',
        paymentOrderId: 'WX180011',
        createdAt: new Date('2026-05-01T00:00:00.000Z'),
      },
    ]);
    prismaService.storeMembershipPromoRecord.findMany.mockResolvedValue([
      {
        id: 7,
        inviteeName: '李四',
        inviteePhone: '159****4321',
        registeredAt: new Date('2026-05-10T00:00:00.000Z'),
        hasCharged: true,
        chargedAmount: 9900,
        chargedAt: new Date('2026-05-11T00:00:00.000Z'),
        chargedPlan: 'quarterly',
        rewardBeans: 22,
        settled: false,
      },
      {
        id: 8,
        inviteeName: '王五',
        inviteePhone: '187****3344',
        registeredAt: new Date('2026-05-12T00:00:00.000Z'),
        hasCharged: false,
        chargedAmount: null,
        chargedAt: null,
        chargedPlan: null,
        rewardBeans: null,
        settled: false,
      },
    ]);

    await expect(service.getCenter(user)).resolves.toEqual({
      memberInfo: {
        isActive: true,
        isExpired: false,
        planId: 'quarterly',
        expiredAt: new Date('2099-05-01T00:00:00.000Z').getTime(),
        inviteCode: 'TEST1234',
        totalPoints: 188,
        availablePoints: 88,
        capabilities: buildMembershipCapabilities('quarterly'),
      },
      remainingDays: aNonNegativeNumber,
      stats: {
        partnerCount: 1,
        totalPromos: 2,
        chargedPromos: 1,
      },
      paidOrderCount: 2,
      myPartnerApplication: {
        id: '11',
        name: '王建国',
        phone: '13800138000',
        idCard: '44030119900101123X',
        region: ['广东省', '深圳市', '南山区'],
        paymentMethod: 'wechat',
        paymentAccount: 'wx_test',
        intention: 'resource',
        status: 'approved',
        createdAt: new Date('2026-05-01T00:00:00.000Z').getTime(),
        reviewedAt: new Date('2026-05-02T00:00:00.000Z').getTime(),
        joinedAt: new Date('2026-05-02T00:00:00.000Z').getTime(),
        applyReason: '有行业资源',
        followUpNotes: [],
        beanBalance: 25,
        totalEarnedBeans: 60,
        totalWithdrawnBeans: 10,
      },
      approvedPartner: {
        id: '11',
        name: '王建国',
        phone: '13800138000',
        joinedAt: new Date('2026-05-02T00:00:00.000Z').getTime(),
        beanBalance: 25,
        totalEarnedBeans: 60,
        totalWithdrawnBeans: 10,
      },
      approvedPartners: [
        {
          id: '11',
          name: '王建国',
          phone: '13800138000',
          joinedAt: new Date('2026-05-02T00:00:00.000Z').getTime(),
          beanBalance: 25,
          totalEarnedBeans: 60,
          totalWithdrawnBeans: 10,
        },
      ],
    });
  });

  it('getCenter 对历史 AGES 会员按 730 天期限返回到期时间和剩余天数', async () => {
    const fixedNow = new Date('2026-05-22T00:00:00.000Z').getTime();
    const membershipStartAt = new Date('2026-05-01T00:00:00.000Z');
    const dateNowSpy = jest.spyOn(Date, 'now').mockReturnValue(fixedNow);

    try {
      prismaService.storeMembershipProfile.upsert.mockResolvedValue({
        id: 3,
        storeId: 18,
        currentPlanId: 'yearly',
        startsAt: membershipStartAt,
        expiresAt: null,
        totalPoints: 1880,
        availablePoints: 1280,
      });
      prismaService.storePartner.findUnique.mockResolvedValue(null);
      prismaService.storeMembershipOrder.findMany.mockResolvedValue([]);
      prismaService.storeMembershipPromoRecord.findMany.mockResolvedValue([]);

      await expect(service.getCenter(user)).resolves.toEqual({
        memberInfo: {
          isActive: true,
          isExpired: false,
          planId: 'yearly',
          displayPlanName: 'AGES会员',
          expiredAt: membershipStartAt.getTime() + 730 * 24 * 60 * 60 * 1000,
          inviteCode: 'TEST1234',
          totalPoints: 1880,
          availablePoints: 1280,
          // yearly + expiresAt=null 的历史永久会员，能力档位识别为 lifetime
          capabilities: buildMembershipCapabilities('lifetime'),
        },
        remainingDays: 709,
        stats: {
          partnerCount: 0,
          totalPromos: 0,
          chargedPromos: 0,
        },
        paidOrderCount: 0,
        myPartnerApplication: null,
        approvedPartner: null,
        approvedPartners: [],
      });
    } finally {
      dateNowSpy.mockRestore();
    }
  });

  it('getProfile 返回会员信息和审批通过合伙人的纯利豆余额', async () => {
    prismaService.storeMembershipProfile.upsert.mockResolvedValue({
      id: 3,
      storeId: 18,
      currentPlanId: 'quarterly',
      startsAt: new Date('2026-05-01T00:00:00.000Z'),
      expiresAt: new Date('2099-05-01T00:00:00.000Z'),
      totalPoints: 188,
      availablePoints: 88,
    });
    prismaService.storePartner.findUnique.mockResolvedValue({
      id: 11,
      status: 'approved',
      name: '王建国',
      phone: '13800138000',
      idCard: '44030119900101123X',
      region: [],
      intention: 'resource',
      applyReason: null,
      paymentAccountType: 'wechat',
      paymentAccountNo: 'wx_test',
      paymentAccountName: '王建国',
      beanBalance: 25,
      totalEarnedBeans: 60,
      totalWithdrawnBeans: 10,
      joinedAt: new Date('2026-05-02T00:00:00.000Z'),
      reviewedAt: new Date('2026-05-02T00:00:00.000Z'),
      createdAt: new Date('2026-05-01T00:00:00.000Z'),
    });
    prismaService.storeMembershipOrder.findMany.mockResolvedValue([]);
    prismaService.storeMembershipPromoRecord.findMany.mockResolvedValue([]);

    await expect(service.getProfile(user)).resolves.toEqual({
      memberInfo: {
        isActive: true,
        isExpired: false,
        planId: 'quarterly',
        expiredAt: new Date('2099-05-01T00:00:00.000Z').getTime(),
        inviteCode: 'TEST1234',
        totalPoints: 188,
        availablePoints: 88,
        capabilities: buildMembershipCapabilities('quarterly'),
      },
      approvedPartner: {
        id: '11',
        name: '王建国',
        phone: '13800138000',
        joinedAt: new Date('2026-05-02T00:00:00.000Z').getTime(),
        beanBalance: 25,
        totalEarnedBeans: 60,
        totalWithdrawnBeans: 10,
      },
      approvedPartners: [
        {
          id: '11',
          name: '王建国',
          phone: '13800138000',
          joinedAt: new Date('2026-05-02T00:00:00.000Z').getTime(),
          beanBalance: 25,
          totalEarnedBeans: 60,
          totalWithdrawnBeans: 10,
        },
      ],
    });
  });

  it('listOrders 返回订单列表和汇总金额', async () => {
    prismaService.storeMembershipProfile.upsert.mockResolvedValue({
      id: 3,
      storeId: 18,
      currentPlanId: null,
      startsAt: null,
      expiresAt: null,
      totalPoints: 0,
      availablePoints: 0,
    });
    prismaService.storeMembershipOrder.count.mockResolvedValue(2);
    prismaService.storeMembershipOrder.findMany.mockResolvedValue([
      {
        id: 21,
        planId: 'quarterly',
        planName: '季度会员',
        amount: 9900,
        pointsUsed: 0,
        beansUsed: 0,
        status: 'paid',
        paymentChannel: 'wechat',
        paymentOrderId: 'WX180001',
        createdAt: new Date('2026-05-14T10:00:00.000Z'),
      },
      {
        id: 22,
        planId: 'monthly',
        planName: '月度会员',
        amount: 3300,
        pointsUsed: 500,
        beansUsed: 10,
        status: 'paid',
        paymentChannel: 'wechat',
        paymentOrderId: 'WX180002',
        createdAt: new Date('2026-05-13T10:00:00.000Z'),
      },
    ]);
    prismaService.storeMembershipOrder.aggregate.mockResolvedValue({
      _sum: { amount: 13200 },
    });

    await expect(service.listOrders(user)).resolves.toEqual({
      overview: {
        orderCount: 2,
        totalAmount: 13200, // 后端统一返回分，前端统一消费分
      },
      items: [
        {
          id: '21',
          planId: 'quarterly',
          planName: '季度会员',
          amount: 9900, // 后端统一返回分，前端统一消费分
          pointsUsed: 0,
          beansUsed: 0,
          status: 'paid',
          createdAt: new Date('2026-05-14T10:00:00.000Z').getTime(),
          wxOrderId: 'WX180001',
        },
        {
          id: '22',
          planId: 'monthly',
          planName: '月度会员',
          amount: 3300, // 后端统一返回分，前端统一消费分
          pointsUsed: 500,
          beansUsed: 10,
          status: 'paid',
          createdAt: new Date('2026-05-13T10:00:00.000Z').getTime(),
          wxOrderId: 'WX180002',
        },
      ],
      meta: {
        page: 1,
        pageSize: 20,
        total: 2,
        totalPages: 1,
      },
    });
  });

  it('listOrders 汇总仅统计已支付订单，列表保留全部状态', async () => {
    prismaService.storeMembershipProfile.upsert.mockResolvedValue({
      id: 3,
      storeId: 18,
      currentPlanId: null,
      startsAt: null,
      expiresAt: null,
      totalPoints: 0,
      availablePoints: 0,
    });
    // 第 1 次 count = 全量订单数（用于分页 meta.total）；第 2 次 count = 已支付订单数（overview.orderCount）
    prismaService.storeMembershipOrder.count
      .mockReset()
      .mockResolvedValueOnce(3)
      .mockResolvedValueOnce(2);
    prismaService.storeMembershipOrder.findMany.mockResolvedValue([
      {
        id: 21,
        planId: 'quarterly',
        planName: '季度会员',
        amount: 9900,
        pointsUsed: 0,
        beansUsed: 0,
        status: 'paid',
        paymentChannel: 'wechat',
        paymentOrderId: 'WX180001',
        createdAt: new Date('2026-05-14T10:00:00.000Z'),
      },
      {
        id: 22,
        planId: 'monthly',
        planName: '月度会员',
        amount: 3300,
        pointsUsed: 500,
        beansUsed: 10,
        status: 'paid',
        paymentChannel: 'wechat',
        paymentOrderId: 'WX180002',
        createdAt: new Date('2026-05-13T10:00:00.000Z'),
      },
      {
        id: 23,
        planId: 'yearly',
        planName: '年度会员',
        amount: 5000,
        pointsUsed: 0,
        beansUsed: 0,
        status: 'refunded',
        paymentChannel: 'wechat',
        paymentOrderId: 'WX180003',
        createdAt: new Date('2026-05-12T10:00:00.000Z'),
      },
    ]);
    prismaService.storeMembershipOrder.aggregate.mockResolvedValue({
      _sum: { amount: 13200 },
    });

    await expect(service.listOrders(user)).resolves.toEqual({
      overview: {
        orderCount: 2, // 仅已支付
        totalAmount: 13200, // 仅已支付金额（9900 + 3300），不含 refunded 的 5000
      },
      items: [
        {
          id: '21',
          planId: 'quarterly',
          planName: '季度会员',
          amount: 9900,
          pointsUsed: 0,
          beansUsed: 0,
          status: 'paid',
          createdAt: new Date('2026-05-14T10:00:00.000Z').getTime(),
          wxOrderId: 'WX180001',
        },
        {
          id: '22',
          planId: 'monthly',
          planName: '月度会员',
          amount: 3300,
          pointsUsed: 500,
          beansUsed: 10,
          status: 'paid',
          createdAt: new Date('2026-05-13T10:00:00.000Z').getTime(),
          wxOrderId: 'WX180002',
        },
        {
          id: '23',
          planId: 'yearly',
          planName: '年度会员',
          amount: 5000,
          pointsUsed: 0,
          beansUsed: 0,
          status: 'refunded',
          createdAt: new Date('2026-05-12T10:00:00.000Z').getTime(),
          wxOrderId: 'WX180003',
        },
      ],
      meta: {
        page: 1,
        pageSize: 20,
        total: 3, // 列表分页基于全量订单（含 refunded）
        totalPages: 1,
      },
    });
  });

  it('listPointsLogs 返回积分汇总和明细列表', async () => {
    prismaService.storeMembershipProfile.upsert.mockResolvedValue({
      id: 3,
      storeId: 18,
      currentPlanId: 'yearly',
      startsAt: new Date('2026-05-01T00:00:00.000Z'),
      expiresAt: new Date('2099-05-01T00:00:00.000Z'),
      totalPoints: 1880,
      availablePoints: 1280,
    });
    prismaService.storeMembershipPointsLog.findMany.mockResolvedValue([
      {
        id: 1,
        source: 'purchase_bonus',
        changeType: 'increase',
        changeAmount: 1500,
        description: '购买年度会员赠积分',
        expireAt: null,
        createdAt: new Date('2026-05-10T00:00:00.000Z'),
      },
      {
        id: 2,
        source: 'deduct_payment',
        changeType: 'decrease',
        changeAmount: 200,
        description: '订阅季度会员抵扣',
        expireAt: null,
        createdAt: new Date('2026-05-12T00:00:00.000Z'),
      },
    ]);

    await expect(service.listPointsLogs(user)).resolves.toEqual({
      memberInfo: {
        isActive: true,
        isExpired: false,
        planId: 'yearly',
        expiredAt: new Date('2099-05-01T00:00:00.000Z').getTime(),
        inviteCode: 'TEST1234',
        totalPoints: 1880,
        availablePoints: 1280,
        capabilities: buildMembershipCapabilities('yearly'),
      },
      overview: {
        availablePoints: 1280,
        totalEarned: 1500,
        totalSpent: 200,
        deductibleAmount: 1200, // 1280 积分 ÷ 100 = 12 元 = 1200 分
        canUsePoints: true,
      },
      items: [
        {
          id: 'pts-1',
          amount: 1500,
          type: 'earn',
          source: 'purchase_bonus',
          description: '购买年度会员赠积分',
          createdAt: new Date('2026-05-10T00:00:00.000Z').getTime(),
        },
        {
          id: 'pts-2',
          amount: -200,
          type: 'spend',
          source: 'deduct_payment',
          description: '订阅季度会员抵扣',
          createdAt: new Date('2026-05-12T00:00:00.000Z').getTime(),
        },
      ],
    });
  });

  it('applyPartner 在没有历史记录时创建待审核申请', async () => {
    prismaService.store.findFirst.mockResolvedValue({ id: 18 });
    prismaService.storePartner.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        id: 12,
        status: 'pending',
        name: '张三',
        phone: '13800138000',
        idCard: '44030119900101123X',
        region: ['广东省', '深圳市', '南山区'],
        intention: 'resource',
        applyReason: '有行业资源',
        paymentAccountType: 'wechat',
        paymentAccountNo: 'wx_test',
        paymentAccountName: '张三',
        beanBalance: 0,
        totalEarnedBeans: 0,
        totalWithdrawnBeans: 0,
        joinedAt: null,
        reviewedAt: null,
        createdAt: new Date('2026-05-15T00:00:00.000Z'),
      });
    prismaService.storePartnerApplication.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: 101,
          storeId: 18,
          status: 'pending',
          name: '张三',
          phone: '13800138000',
          idCard: '44030119900101123X',
          region: ['广东省', '深圳市', '南山区'],
          intention: 'resource',
          applyReason: '有行业资源',
          paymentAccountType: 'wechat',
          paymentAccountNo: 'wx_test',
          paymentAccountName: '张三',
          reviewedAt: null,
          joinedAt: null,
          createdAt: new Date('2026-05-15T00:00:00.000Z'),
          followUpNotes: [],
        },
      ]);
    prismaService.storeMembershipPromoRecord.findMany.mockResolvedValue([]);

    const result = await service.applyPartner(user, {
      name: '张三',
      phone: '13800138000',
      idCard: '44030119900101123X',
      region: ['广东省', '深圳市', '南山区'],
      paymentMethod: 'wechat',
      paymentAccount: 'wx_test',
      intention: 'resource',
      applyReason: '有行业资源',
    });

    expect(prismaService.storePartnerApplication.create).toHaveBeenCalledWith({
      data: {
        storeId: 18,
        status: 'pending',
        name: '张三',
        phone: '13800138000',
        idCard: '44030119900101123X',
        region: ['广东省', '深圳市', '南山区'],
        intention: 'resource',
        applyReason: '有行业资源',
        paymentAccountType: 'wechat',
        paymentAccountNo: 'wx_test',
        paymentAccountName: '张三',
      },
    });
    expect(
      cacheInvalidatorService.invalidateMembershipDerived,
    ).toHaveBeenCalled();
    expect(prismaService.storePartner.upsert).not.toHaveBeenCalled();
    expect(prismaService.storePartner.create).not.toHaveBeenCalled();
    expect(result.currentApplication?.id).toBe('101');
    expect(result.currentApplication?.status).toBe('pending');
    expect(result.applications).toHaveLength(1);
  });

  it('applyPartner 在已有正式合伙人时拒绝任何再次申请（一个账号只能有一个合伙人）', async () => {
    prismaService.store.findFirst.mockResolvedValue({ id: 18 });
    prismaService.storePartner.findUnique.mockResolvedValue({
      id: 12,
      status: 'approved',
      name: '王建国',
      phone: '13800138000',
      idCard: '44030119900101123X',
      region: ['广东省', '深圳市', '南山区'],
      intention: 'resource',
      applyReason: '有行业资源',
      paymentAccountType: 'wechat',
      paymentAccountNo: 'wx_test',
      paymentAccountName: '王建国',
      beanBalance: 18,
      totalEarnedBeans: 30,
      totalWithdrawnBeans: 12,
      joinedAt: new Date('2026-05-15T00:00:00.000Z'),
      reviewedAt: new Date('2026-05-15T00:00:00.000Z'),
      createdAt: new Date('2026-05-15T00:00:00.000Z'),
    });
    prismaService.storePartnerApplication.findMany.mockResolvedValue([]);
    prismaService.storeMembershipPromoRecord.findMany.mockResolvedValue([]);

    await expect(
      service.applyPartner(user, {
        name: '李四',
        phone: '13900139000',
        idCard: '110101199203071234',
        region: ['北京市', '北京市', '东城区'],
        paymentMethod: 'alipay',
        paymentAccount: 'alipay_ls',
        intention: 'agent',
        applyReason: '想拓展本地渠道',
      }),
    ).rejects.toThrow('该合伙人已通过审核，无需重复申请');
    expect(prismaService.storePartnerApplication.create).not.toHaveBeenCalled();
  });

  it('applyPartner 在同一申请人已通过审核时拒绝重复申请', async () => {
    prismaService.store.findFirst.mockResolvedValue({ id: 18 });
    prismaService.storePartner.findUnique.mockResolvedValue({
      id: 12,
      status: 'approved',
      name: '王建国',
      phone: '13800138000',
      idCard: '44030119900101123X',
      region: ['广东省', '深圳市', '南山区'],
      intention: 'resource',
      applyReason: '有行业资源',
      paymentAccountType: 'wechat',
      paymentAccountNo: 'wx_test',
      paymentAccountName: '王建国',
      beanBalance: 18,
      totalEarnedBeans: 30,
      totalWithdrawnBeans: 12,
      joinedAt: new Date('2026-05-15T00:00:00.000Z'),
      reviewedAt: new Date('2026-05-15T00:00:00.000Z'),
      createdAt: new Date('2026-05-15T00:00:00.000Z'),
    });
    prismaService.storePartnerApplication.findMany.mockResolvedValue([]);

    await expect(
      service.applyPartner(user, {
        name: '王建国',
        phone: '13800138000',
        idCard: '44030119900101123x',
        region: ['广东省', '深圳市', '南山区'],
        paymentMethod: 'wechat',
        paymentAccount: 'wx_test',
        intention: 'resource',
        applyReason: '重复申请',
      }),
    ).rejects.toThrow('该合伙人已通过审核，无需重复申请');
    expect(prismaService.storePartnerApplication.create).not.toHaveBeenCalled();
  });

  it('applyPartner 手机号相同但身份证不同时仍拒绝再次申请', async () => {
    prismaService.store.findFirst.mockResolvedValue({ id: 18 });
    // 已有合伙人手机号相同，但身份证不同
    prismaService.storePartner.findUnique.mockResolvedValue({
      id: 13,
      status: 'approved',
      name: '另一个人',
      phone: '13142342342',
      idCard: '110101199001011234',
      region: ['北京市', '北京市', '东城区'],
      intention: 'agent',
      applyReason: '其他原因',
      paymentAccountType: 'alipay',
      paymentAccountNo: 'other_account',
      paymentAccountName: '另一个人',
      beanBalance: 0,
      totalEarnedBeans: 0,
      totalWithdrawnBeans: 0,
      joinedAt: new Date('2026-05-15T00:00:00.000Z'),
      reviewedAt: new Date('2026-05-15T00:00:00.000Z'),
      createdAt: new Date('2026-05-15T00:00:00.000Z'),
    });
    prismaService.storePartnerApplication.findMany.mockResolvedValue([]);

    await expect(
      service.applyPartner(user, {
        name: '发送东方说的是的',
        phone: '13142342342',
        idCard: '53250119940506125X',
        region: ['110000', '110100', '110101'],
        paymentMethod: 'alipay',
        paymentAccount: '大撒',
        intention: 'other',
        applyReason: '大撒',
      }),
    ).rejects.toThrow('该合伙人已通过审核，无需重复申请');
    expect(prismaService.storePartnerApplication.create).not.toHaveBeenCalled();
  });

  it('applyPartner 已有待审核申请时拒绝重复提交', async () => {
    prismaService.store.findFirst.mockResolvedValue({ id: 18 });
    prismaService.storePartner.findUnique.mockResolvedValue(null);
    prismaService.storePartnerApplication.findMany.mockResolvedValue([
      {
        id: 101,
        storeId: 18,
        status: 'pending',
        name: '张三',
        phone: '13800138000',
        idCard: '44030119900101123X',
        region: ['广东省', '深圳市', '南山区'],
        intention: 'resource',
        applyReason: '有行业资源',
        paymentAccountType: 'wechat',
        paymentAccountNo: 'wx_test',
        paymentAccountName: '张三',
        reviewedAt: null,
        joinedAt: null,
        createdAt: new Date('2026-05-15T00:00:00.000Z'),
        followUpNotes: [],
      },
    ]);
    prismaService.storeMembershipPromoRecord.findMany.mockResolvedValue([]);

    await expect(
      service.applyPartner(user, {
        name: '张三',
        phone: '13800138000',
        idCard: '44030119900101123X',
        region: ['广东省', '深圳市', '南山区'],
        paymentMethod: 'wechat',
        paymentAccount: 'wx_test',
        intention: 'resource',
        applyReason: '重复提交',
      }),
    ).rejects.toThrow('该合伙人已有申请在审核中，请耐心等待');
    expect(prismaService.storePartnerApplication.create).not.toHaveBeenCalled();
  });

  it('applyPartner 仅有已驳回申请时允许重新申请', async () => {
    prismaService.store.findFirst.mockResolvedValue({ id: 18 });
    prismaService.storePartner.findUnique.mockResolvedValue(null);
    const rejectedApplication = {
      id: 101,
      storeId: 18,
      status: 'rejected',
      name: '张三',
      phone: '13800138000',
      idCard: '44030119900101123X',
      region: ['广东省', '深圳市', '南山区'],
      intention: 'resource',
      applyReason: '资料不全',
      paymentAccountType: 'wechat',
      paymentAccountNo: 'wx_test',
      paymentAccountName: '张三',
      reviewedAt: new Date('2026-05-15T00:00:00.000Z'),
      joinedAt: null,
      createdAt: new Date('2026-05-14T00:00:00.000Z'),
      followUpNotes: [],
    };
    const newApplication = {
      ...rejectedApplication,
      id: 102,
      status: 'pending',
      createdAt: new Date('2026-05-16T00:00:00.000Z'),
    };
    prismaService.storePartnerApplication.findMany
      .mockResolvedValueOnce([rejectedApplication])
      .mockResolvedValueOnce([newApplication, rejectedApplication]);
    prismaService.storeMembershipPromoRecord.findMany.mockResolvedValue([]);

    const result = await service.applyPartner(user, {
      name: '张三',
      phone: '13800138000',
      idCard: '44030119900101123X',
      region: ['广东省', '深圳市', '南山区'],
      paymentMethod: 'wechat',
      paymentAccount: 'wx_test',
      intention: 'resource',
      applyReason: '补充资料后重新申请',
    });

    expect(prismaService.storePartnerApplication.create).toHaveBeenCalled();
    expect(result.currentApplication?.status).toBe('pending');
    expect(result.applications.some((a) => a.id === '102')).toBe(true);
  });

  it('markPartnerApplicationReviewing 将申请切换为审核中', async () => {
    prismaService.storePartnerApplication.findUnique.mockResolvedValue({
      id: 101,
      storeId: 18,
      status: 'pending',
      name: '张三',
      phone: '13800138000',
      idCard: '44030119900101123X',
      region: ['广东省', '深圳市', '南山区'],
      intention: 'resource',
      applyReason: '有行业资源',
      paymentAccountType: 'wechat',
      paymentAccountNo: 'wx_test',
      paymentAccountName: '张三',
      reviewedAt: null,
      joinedAt: null,
      createdAt: new Date('2026-05-15T00:00:00.000Z'),
      followUpNotes: [],
    });
    prismaService.storePartnerApplication.updateMany.mockResolvedValue({
      count: 1,
    });
    prismaService.storePartner.findUnique.mockResolvedValue({
      id: 12,
      status: 'reviewing',
      name: '张三',
      phone: '13800138000',
      idCard: '44030119900101123X',
      region: ['广东省', '深圳市', '南山区'],
      intention: 'resource',
      applyReason: '有行业资源',
      paymentAccountType: 'wechat',
      paymentAccountNo: 'wx_test',
      paymentAccountName: '张三',
      beanBalance: 0,
      totalEarnedBeans: 0,
      totalWithdrawnBeans: 0,
      joinedAt: null,
      reviewedAt: null,
      createdAt: new Date('2026-05-15T00:00:00.000Z'),
    });
    prismaService.storePartnerApplication.findMany.mockResolvedValue([
      {
        id: 101,
        storeId: 18,
        status: 'reviewing',
        name: '张三',
        phone: '13800138000',
        idCard: '44030119900101123X',
        region: ['广东省', '深圳市', '南山区'],
        intention: 'resource',
        applyReason: '有行业资源',
        paymentAccountType: 'wechat',
        paymentAccountNo: 'wx_test',
        paymentAccountName: '张三',
        reviewedAt: null,
        joinedAt: null,
        createdAt: new Date('2026-05-15T00:00:00.000Z'),
        followUpNotes: [],
      },
    ]);
    prismaService.storeMembershipPromoRecord.findMany.mockResolvedValue([]);

    const result = await service.markPartnerApplicationReviewing(user, 101);

    expect(
      prismaService.storePartnerApplication.updateMany,
    ).toHaveBeenCalledWith({
      where: {
        id: 101,
        storeId: 18,
        status: 'pending',
      },
      data: {
        status: 'reviewing',
        reviewedAt: null,
        joinedAt: null,
      },
    });
    expect(
      cacheInvalidatorService.invalidateMembershipDerived,
    ).toHaveBeenCalled();
    expect(prismaService.storePartner.upsert).not.toHaveBeenCalled();
    expect(prismaService.storePartner.update).not.toHaveBeenCalled();
    expect(result.currentApplication?.status).toBe('reviewing');
  });

  it('approvePartnerApplication 审核通过后同步正式合伙人状态', async () => {
    const approvedAt = new Date('2026-05-16T09:00:00.000Z');
    prismaService.storePartnerApplication.findUnique.mockResolvedValue({
      id: 101,
      storeId: 18,
      status: 'reviewing',
      name: '张三',
      phone: '13800138000',
      idCard: '44030119900101123X',
      region: ['广东省', '深圳市', '南山区'],
      intention: 'resource',
      applyReason: '有行业资源',
      paymentAccountType: 'wechat',
      paymentAccountNo: 'wx_test',
      paymentAccountName: '张三',
      reviewedAt: null,
      joinedAt: null,
      createdAt: new Date('2026-05-15T00:00:00.000Z'),
      followUpNotes: [],
    });
    prismaService.storePartnerApplication.updateMany.mockResolvedValue({
      count: 1,
    });
    prismaService.storePartner.findUnique.mockResolvedValue(null);
    // findFirst is called 3 times:
    // 1. findStorePartnerByApplicant by idCard (returns null)
    // 2. findStorePartnerByApplicant by phone (returns null)
    // 3. buildPartnerProfileByStoreId via findCurrentStorePartner (returns new partner)
    prismaService.storePartner.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        id: 12,
        status: 'approved',
        name: '张三',
        phone: '13800138000',
        idCard: '44030119900101123X',
        region: ['广东省', '深圳市', '南山区'],
        intention: 'resource',
        applyReason: '有行业资源',
        paymentAccountType: 'wechat',
        paymentAccountNo: 'wx_test',
        paymentAccountName: '张三',
        beanBalance: 18,
        totalEarnedBeans: 30,
        totalWithdrawnBeans: 12,
        joinedAt: approvedAt,
        reviewedAt: approvedAt,
        createdAt: new Date('2026-05-15T00:00:00.000Z'),
      });
    prismaService.storePartnerApplication.findMany.mockResolvedValue([
      {
        id: 101,
        storeId: 18,
        status: 'approved',
        name: '张三',
        phone: '13800138000',
        idCard: '44030119900101123X',
        region: ['广东省', '深圳市', '南山区'],
        intention: 'resource',
        applyReason: '有行业资源',
        paymentAccountType: 'wechat',
        paymentAccountNo: 'wx_test',
        paymentAccountName: '张三',
        reviewedAt: approvedAt,
        joinedAt: approvedAt,
        createdAt: new Date('2026-05-15T00:00:00.000Z'),
        followUpNotes: [],
      },
    ]);
    prismaService.storeMembershipPromoRecord.findMany.mockResolvedValue([]);

    const result = await service.approvePartnerApplication(user, 101);

    expect(
      prismaService.storePartnerApplication.updateMany,
    ).toHaveBeenCalledWith({
      where: {
        id: 101,
        storeId: 18,
        status: { in: ['pending', 'reviewing'] },
      },
      data: {
        status: 'approved',
        reviewedAt: aValidDate,
        joinedAt: aValidDate,
      },
    });
    expect(prismaService.storePartner.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          storeId: 18,
          status: 'approved',
          reviewedAt: aValidDate,
          joinedAt: aValidDate,
        }),
      }),
    );
    expect(
      cacheInvalidatorService.invalidateMembershipDerived,
    ).toHaveBeenCalled();
    expect(result.isPartner).toBe(true);
    expect(result.currentApplication?.status).toBe('approved');
    expect(result.approvedPartner?.beanBalance).toBe(18);
  });

  it('cancelPartnerApplication 删除待审核申请并返回最新列表', async () => {
    prismaService.store.findFirst.mockResolvedValue({ id: 18 });
    prismaService.storePartnerApplication.findUnique.mockResolvedValue({
      id: 101,
      storeId: 18,
      status: 'pending',
      name: '张三',
      phone: '13800138000',
      idCard: '44030119900101123X',
      region: ['广东省', '深圳市', '南山区'],
      intention: 'resource',
      applyReason: '有行业资源',
      paymentAccountType: 'wechat',
      paymentAccountNo: 'wx_test',
      paymentAccountName: '张三',
      reviewedAt: null,
      joinedAt: null,
      createdAt: new Date('2026-05-15T00:00:00.000Z'),
      followUpNotes: [],
    });
    prismaService.storePartnerApplication.deleteMany.mockResolvedValue({
      count: 1,
    });
    prismaService.storePartner.findUnique.mockResolvedValue(null);
    prismaService.storePartnerApplication.findMany.mockResolvedValue([]);
    prismaService.storeMembershipPromoRecord.findMany.mockResolvedValue([]);
    const result = await service.cancelPartnerApplication(user, 101);

    expect(
      prismaService.storePartnerApplication.deleteMany,
    ).toHaveBeenCalledWith({
      where: {
        id: 101,
        storeId: 18,
        status: { in: ['pending', 'reviewing'] },
      },
    });
    expect(
      cacheInvalidatorService.invalidateMembershipDerived,
    ).toHaveBeenCalled();
    expect(prismaService.storePartner.deleteMany).not.toHaveBeenCalled();
    expect(result.currentApplication).toBeNull();
    expect(result.applications).toEqual([]);
  });

  it('getPromoCenter 返回全量和分时段推广统计', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-05-16T12:00:00.000Z'));
    prismaService.storeMembershipProfile.upsert.mockResolvedValue({
      id: 3,
      storeId: 18,
      currentPlanId: 'quarterly',
      startsAt: new Date('2026-05-01T00:00:00.000Z'),
      expiresAt: new Date('2099-05-01T00:00:00.000Z'),
      totalPoints: 188,
      availablePoints: 88,
    });
    prismaService.storePartner.findUnique.mockResolvedValue({
      id: 11,
      status: 'approved',
      name: '王建国',
      phone: '13800138000',
      idCard: '44030119900101123X',
      region: [],
      intention: 'resource',
      applyReason: null,
      paymentAccountType: 'wechat',
      paymentAccountNo: 'wx_test',
      paymentAccountName: '王建国',
      beanBalance: 25,
      totalEarnedBeans: 60,
      totalWithdrawnBeans: 10,
      joinedAt: new Date('2026-05-02T00:00:00.000Z'),
      reviewedAt: new Date('2026-05-02T00:00:00.000Z'),
      createdAt: new Date('2026-05-01T00:00:00.000Z'),
    });
    prismaService.storeMembershipPromoRecord.findMany.mockResolvedValue([
      {
        id: 7,
        inviteeName: '今日已充值',
        inviteePhone: '159****4321',
        registeredAt: new Date('2026-05-16T08:00:00.000Z'),
        hasCharged: true,
        chargedAmount: 9900,
        chargedAt: new Date('2026-05-16T09:00:00.000Z'),
        chargedPlan: 'quarterly',
        rewardBeans: 22,
        settled: false,
      },
      {
        id: 8,
        inviteeName: '本月未充值',
        inviteePhone: '187****3344',
        registeredAt: new Date('2026-05-10T08:00:00.000Z'),
        hasCharged: false,
        chargedAmount: null,
        chargedAt: null,
        chargedPlan: null,
        rewardBeans: null,
        settled: false,
      },
      {
        id: 9,
        inviteeName: '今年已充值',
        inviteePhone: '186****2233',
        registeredAt: new Date('2026-02-10T08:00:00.000Z'),
        hasCharged: true,
        chargedAmount: 3800,
        chargedAt: new Date('2026-02-11T08:00:00.000Z'),
        chargedPlan: 'monthly',
        rewardBeans: 20,
        settled: true,
      },
      {
        id: 10,
        inviteeName: '去年记录',
        inviteePhone: '185****1122',
        registeredAt: new Date('2025-12-31T08:00:00.000Z'),
        hasCharged: true,
        chargedAmount: 36900,
        chargedAt: new Date('2025-12-31T09:00:00.000Z'),
        chargedPlan: 'yearly',
        rewardBeans: 100,
        settled: true,
      },
    ]);

    const result = await service.getPromoCenter(user);

    expect(result.stats).toEqual({
      totalPromos: 4,
      chargedPromos: 3,
      promoRate: 75,
      earnedBeans: 142,
    });
    expect(result.statsByPeriod.today).toEqual({
      totalPromos: 1,
      chargedPromos: 1,
      promoRate: 100,
      earnedBeans: 22,
    });
    expect(result.statsByPeriod.month).toEqual({
      totalPromos: 2,
      chargedPromos: 1,
      promoRate: 50,
      earnedBeans: 22,
    });
    expect(result.statsByPeriod.year).toEqual({
      totalPromos: 3,
      chargedPromos: 2,
      promoRate: 67,
      earnedBeans: 42,
    });

    jest.useRealTimers();
  });

  it('getPromoCenter 对已审核合伙人 0 个本月付费推广仍返回新星等级', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-05-16T12:00:00.000Z'));
    prismaService.storeMembershipProfile.upsert.mockResolvedValue({
      id: 3,
      storeId: 18,
      currentPlanId: 'quarterly',
      startsAt: new Date('2026-05-01T00:00:00.000Z'),
      expiresAt: new Date('2099-05-01T00:00:00.000Z'),
      totalPoints: 188,
      availablePoints: 88,
    });
    prismaService.storePartner.findUnique.mockResolvedValue({
      id: 11,
      status: 'approved',
      name: '王建国',
      phone: '13800138000',
      idCard: '44030119900101123X',
      region: [],
      intention: 'resource',
      applyReason: null,
      paymentAccountType: 'wechat',
      paymentAccountNo: 'wx_test',
      paymentAccountName: '王建国',
      beanBalance: 0,
      totalEarnedBeans: 0,
      totalWithdrawnBeans: 0,
      joinedAt: new Date('2026-05-02T00:00:00.000Z'),
      reviewedAt: new Date('2026-05-02T00:00:00.000Z'),
      createdAt: new Date('2026-05-01T00:00:00.000Z'),
    });
    prismaService.storeMembershipPromoRecord.findMany.mockResolvedValue([]);

    const result = await service.getPromoCenter(user);

    expect(result.level).toEqual({
      partnerLevel: 'star',
      monthChargedCount: 0,
      monthCountToNextLevel: 10,
      currentLevelRewards: {
        monthly: 8,
        quarterly: 22,
        yearly: 92,
        lifetime: 0,
      },
    });

    jest.useRealTimers();
  });

  it('rejectPartnerApplication 会写入驳回备注并返回历史备注', async () => {
    const rejectedAt = new Date('2026-05-16T10:00:00.000Z');
    prismaService.storePartnerApplication.findUnique.mockResolvedValue({
      id: 101,
      storeId: 18,
      status: 'pending',
      name: '张三',
      phone: '13800138000',
      idCard: '44030119900101123X',
      region: ['广东省', '深圳市', '南山区'],
      intention: 'resource',
      applyReason: '有行业资源',
      paymentAccountType: 'wechat',
      paymentAccountNo: 'wx_test',
      paymentAccountName: '张三',
      reviewedAt: null,
      joinedAt: null,
      createdAt: new Date('2026-05-15T00:00:00.000Z'),
      followUpNotes: [],
    });
    prismaService.storePartnerApplication.updateMany.mockResolvedValue({
      count: 1,
    });
    prismaService.storePartner.findUnique.mockResolvedValue({
      id: 12,
      status: 'rejected',
      name: '张三',
      phone: '13800138000',
      idCard: '44030119900101123X',
      region: ['广东省', '深圳市', '南山区'],
      intention: 'resource',
      applyReason: '有行业资源',
      paymentAccountType: 'wechat',
      paymentAccountNo: 'wx_test',
      paymentAccountName: '张三',
      beanBalance: 0,
      totalEarnedBeans: 0,
      totalWithdrawnBeans: 0,
      joinedAt: null,
      reviewedAt: rejectedAt,
      createdAt: new Date('2026-05-15T00:00:00.000Z'),
    });
    prismaService.storePartnerApplication.findMany.mockResolvedValue([
      {
        id: 101,
        storeId: 18,
        status: 'rejected',
        name: '张三',
        phone: '13800138000',
        idCard: '44030119900101123X',
        region: ['广东省', '深圳市', '南山区'],
        intention: 'resource',
        applyReason: '有行业资源',
        paymentAccountType: 'wechat',
        paymentAccountNo: 'wx_test',
        paymentAccountName: '张三',
        reviewedAt: rejectedAt,
        joinedAt: null,
        createdAt: new Date('2026-05-15T00:00:00.000Z'),
        followUpNotes: [
          {
            id: 9,
            content: '资料不完整，请补充身份证照片',
            createdAt: rejectedAt,
          },
        ],
      },
    ]);
    prismaService.storeMembershipPromoRecord.findMany.mockResolvedValue([]);

    const result = await service.rejectPartnerApplication(user, 101, {
      reason: '资料不完整，请补充身份证照片',
    });

    expect(
      prismaService.storePartnerApplicationNote.create,
    ).toHaveBeenCalledWith({
      data: {
        applicationId: 101,
        content: '资料不完整，请补充身份证照片',
      },
    });
    expect(
      cacheInvalidatorService.invalidateMembershipDerived,
    ).toHaveBeenCalled();
    expect(result.currentApplication?.status).toBe('rejected');
    expect(result.currentApplication?.followUpNotes[0]?.content).toBe(
      '资料不完整，请补充身份证照片',
    );
  });

  it('addPartnerFollowUpNote 会追加跟进备注', async () => {
    const noteAt = new Date('2026-05-16T11:00:00.000Z');
    prismaService.storePartnerApplication.findUnique.mockResolvedValue({
      id: 101,
      storeId: 18,
      status: 'reviewing',
      name: '张三',
      phone: '13800138000',
      idCard: '44030119900101123X',
      region: ['广东省', '深圳市', '南山区'],
      intention: 'resource',
      applyReason: '有行业资源',
      paymentAccountType: 'wechat',
      paymentAccountNo: 'wx_test',
      paymentAccountName: '张三',
      reviewedAt: null,
      joinedAt: null,
      createdAt: new Date('2026-05-15T00:00:00.000Z'),
      followUpNotes: [],
    });
    prismaService.storePartner.findUnique.mockResolvedValue({
      id: 12,
      status: 'reviewing',
      name: '张三',
      phone: '13800138000',
      idCard: '44030119900101123X',
      region: ['广东省', '深圳市', '南山区'],
      intention: 'resource',
      applyReason: '有行业资源',
      paymentAccountType: 'wechat',
      paymentAccountNo: 'wx_test',
      paymentAccountName: '张三',
      beanBalance: 0,
      totalEarnedBeans: 0,
      totalWithdrawnBeans: 0,
      joinedAt: null,
      reviewedAt: null,
      createdAt: new Date('2026-05-15T00:00:00.000Z'),
    });
    prismaService.storePartnerApplication.findMany.mockResolvedValue([
      {
        id: 101,
        storeId: 18,
        status: 'reviewing',
        name: '张三',
        phone: '13800138000',
        idCard: '44030119900101123X',
        region: ['广东省', '深圳市', '南山区'],
        intention: 'resource',
        applyReason: '有行业资源',
        paymentAccountType: 'wechat',
        paymentAccountNo: 'wx_test',
        paymentAccountName: '张三',
        reviewedAt: null,
        joinedAt: null,
        createdAt: new Date('2026-05-15T00:00:00.000Z'),
        followUpNotes: [
          {
            id: 11,
            content: '已电话沟通，待补充银行卡信息',
            createdAt: noteAt,
          },
        ],
      },
    ]);
    prismaService.storeMembershipPromoRecord.findMany.mockResolvedValue([]);

    const result = await service.addPartnerFollowUpNote(user, 101, {
      content: '已电话沟通，待补充银行卡信息',
    });

    expect(
      prismaService.storePartnerApplicationNote.create,
    ).toHaveBeenCalledWith({
      data: {
        applicationId: 101,
        content: '已电话沟通，待补充银行卡信息',
      },
    });
    expect(result.currentApplication?.followUpNotes).toHaveLength(1);
    expect(result.currentApplication?.followUpNotes[0]?.content).toBe(
      '已电话沟通，待补充银行卡信息',
    );
  });

  it('purchaseOrder 仅允许老板操作', async () => {
    prismaService.store.findFirst.mockResolvedValue(null);

    await expect(
      purchaseOrder(user, {
        planId: 'monthly',
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('purchaseOrder 使用积分和纯利豆后创建 paid 订单并更新会员状态', async () => {
    // 冻结时间到 2026-06-10：响应档案取自 update 返回（expiresAt=2026-08-18），
    // 只有 now 早于该到期时间才会被判定为有效会员（否则用真实时钟会随时间失效）
    jest.useFakeTimers().setSystemTime(new Date('2026-06-10T00:00:00.000Z'));

    const partnerWithBeans = {
      id: 11,
      storeId: 18,
      status: 'approved',
      name: '王建国',
      phone: '13800138000',
      idCard: '44030119900101123X',
      region: [],
      intention: 'resource',
      applyReason: null,
      paymentAccountType: 'wechat',
      paymentAccountNo: 'wx_test',
      paymentAccountName: '王建国',
      beanBalance: 20,
      totalEarnedBeans: 20,
      totalWithdrawnBeans: 0,
      joinedAt: new Date('2026-05-01T00:00:00.000Z'),
      reviewedAt: new Date('2026-05-01T00:00:00.000Z'),
      createdAt: new Date('2026-05-01T00:00:00.000Z'),
    };
    const partnerAfterDeduct = {
      ...partnerWithBeans,
      beanBalance: 0,
    };
    prismaService.store.findFirst.mockResolvedValue({ id: 18 });
    prismaService.storeMembershipProfile.upsert.mockResolvedValue({
      id: 3,
      storeId: 18,
      currentPlanId: 'monthly',
      startsAt: new Date('2026-05-01T00:00:00.000Z'),
      expiresAt: new Date('2026-05-20T00:00:00.000Z'),
      totalPoints: 2000,
      availablePoints: 2000,
    });
    // findFirst is called 2 times: findCurrentStorePartner (initial) + findCurrentStorePartner (final for response)
    prismaService.storePartner.findFirst
      .mockResolvedValueOnce(partnerWithBeans)
      .mockResolvedValueOnce(partnerAfterDeduct);
    // 单合伙人扣减：updateMany 返回 { count: 1 }
    prismaService.storePartner.updateMany.mockResolvedValue({ count: 1 });
    prismaService.storePartner.findUnique.mockResolvedValue(partnerAfterDeduct);
    prismaService.storeMembershipProfile.update.mockResolvedValue({
      id: 3,
      storeId: 18,
      currentPlanId: 'quarterly',
      startsAt: new Date('2026-05-01T00:00:00.000Z'),
      expiresAt: new Date('2026-08-18T00:00:00.000Z'),
      totalPoints: 300,
      availablePoints: 300,
    });
    prismaService.storeMembershipOrder.create.mockResolvedValue({
      id: 31,
      planId: 'quarterly',
      planName: '季度会员',
      amount: 5900,
      pointsUsed: 2000,
      beansUsed: 20,
      status: 'paid',
      paymentChannel: 'wechat',
      paymentOrderId: 'WX18123456',
      createdAt: new Date('2026-05-20T00:00:00.000Z'),
    });

    prismaService.storeMembershipOrder.findMany.mockResolvedValue([
      {
        id: 31,
        planId: 'quarterly',
        planName: '季度会员',
        amount: 5900,
        pointsUsed: 2000,
        beansUsed: 20,
        status: 'paid',
        paymentChannel: 'wechat',
        paymentOrderId: 'WX18123456',
        createdAt: new Date('2026-05-20T00:00:00.000Z'),
      },
    ]);

    const result = await purchaseOrder(user, {
      planId: 'quarterly',
      usePoints: 2000,
      useBeans: 20,
    });

    expect(prismaService.storePartner.updateMany).toHaveBeenCalledWith({
      where: {
        id: 11,
        storeId: 18,
        status: 'approved',
        beanBalance: { gte: 20 },
      },
      data: {
        beanBalance: { decrement: 20 },
      },
    });
    expect(
      cacheInvalidatorService.invalidateMembershipDerived,
    ).toHaveBeenCalled();
    expect(prismaService.storePartnerBeanLog.create).toHaveBeenCalledWith({
      data: {
        storeId: 18,
        partnerId: 11,
        source: 'deduct_payment',
        changeAmount: -20,
        description: '纯利豆抵扣 · 订阅季度会员',
        relatedPlanType: 'quarterly',
      },
    });
    expect(
      prismaService.storeMembershipPointsLog.create,
    ).toHaveBeenNthCalledWith(1, {
      data: {
        storeId: 18,
        profileId: 3,
        source: 'deduct_payment',
        changeType: 'decrease',
        changeAmount: 2000,
        description: '订阅季度会员抵扣',
      },
    });
    expect(
      prismaService.storeMembershipPointsLog.create,
    ).toHaveBeenNthCalledWith(2, {
      data: {
        storeId: 18,
        profileId: 3,
        source: 'purchase_bonus',
        changeType: 'increase',
        changeAmount: 300,
        description: '购买季度会员赠积分',
      },
    });
    expect(result).toEqual({
      // 测试模式：权益当场生效，响应带 mode 供前端判定无需轮询
      mode: 'test',
      order: {
        id: '31',
        planId: 'quarterly',
        planName: '季度会员',
        amount: 5900, // 后端统一返回分
        pointsUsed: 2000,
        beansUsed: 20,
        status: 'paid',
        createdAt: new Date('2026-05-20T00:00:00.000Z').getTime(),
        wxOrderId: 'WX18123456',
      },
      profile: {
        memberInfo: {
          isActive: true,
          isExpired: false,
          planId: 'quarterly',
          expiredAt: new Date('2026-08-18T00:00:00.000Z').getTime(),
          inviteCode: 'TEST1234',
          totalPoints: 300,
          availablePoints: 300,
          capabilities: buildMembershipCapabilities('quarterly'),
        },
        approvedPartner: {
          id: '11',
          name: '王建国',
          phone: '13800138000',
          joinedAt: new Date('2026-05-01T00:00:00.000Z').getTime(),
          beanBalance: 0,
          totalEarnedBeans: 20,
          totalWithdrawnBeans: 0,
        },
        approvedPartners: [
          {
            id: '11',
            name: '王建国',
            phone: '13800138000',
            joinedAt: new Date('2026-05-01T00:00:00.000Z').getTime(),
            beanBalance: 0,
            totalEarnedBeans: 20,
            totalWithdrawnBeans: 0,
          },
        ],
      },
      overview: {
        orderCount: 1,
        totalAmount: 5900, // 后端统一返回分
      },
    });
  });

  it('purchaseOrder 购买 lifetime 时按有效期天数写入永久会员主链路', async () => {
    const fixedNow = new Date('2026-05-23T00:00:00.000Z');
    const lifetimeExpiry = new Date(
      fixedNow.getTime() + 730 * 24 * 60 * 60 * 1000,
    );
    jest.useFakeTimers().setSystemTime(fixedNow);

    try {
      prismaService.store.findFirst.mockResolvedValue({ id: 18 });
      prismaService.storeMembershipProfile.upsert.mockResolvedValue({
        id: 3,
        storeId: 18,
        currentPlanId: null,
        startsAt: null,
        expiresAt: null,
        totalPoints: 0,
        availablePoints: 0,
      });
      prismaService.storePartner.findUnique.mockResolvedValue(null);
      prismaService.storeMembershipProfile.update.mockResolvedValue({
        id: 3,
        storeId: 18,
        currentPlanId: 'lifetime',
        startsAt: fixedNow,
        expiresAt: lifetimeExpiry,
        totalPoints: 0,
        availablePoints: 0,
      });
      prismaService.storeMembershipOrder.create.mockResolvedValue({
        id: 40,
        planId: 'lifetime',
        planName: '永久会员',
        amount: 39800,
        pointsUsed: 0,
        beansUsed: 0,
        status: 'paid',
        paymentChannel: 'wechat',
        paymentOrderId: 'WX18129999',
        createdAt: fixedNow,
      });
      prismaService.storeMembershipOrder.findMany.mockResolvedValue([
        {
          id: 40,
          planId: 'lifetime',
          planName: '永久会员',
          amount: 39800,
          pointsUsed: 0,
          beansUsed: 0,
          status: 'paid',
          paymentChannel: 'wechat',
          paymentOrderId: 'WX18129999',
          createdAt: fixedNow,
        },
      ]);

      const result = await purchaseOrder(user, {
        planId: 'lifetime',
      });

      expect(prismaService.storeMembershipProfile.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            currentPlanId: 'lifetime',
            startsAt: fixedNow,
            expiresAt: lifetimeExpiry,
          }),
        }),
      );
      expect(result.profile.memberInfo).toMatchObject({
        isActive: true,
        planId: 'lifetime',
        expiredAt: lifetimeExpiry.getTime(),
        totalPoints: 0,
        availablePoints: 0,
      });
      expect(result.order).toMatchObject({
        planId: 'lifetime',
        planName: '永久会员',
        amount: 39800, // 后端统一返回分
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('purchaseOrder 同级续费时保留原会员类型并叠加时长', async () => {
    // 冻结时间到 2026-06-10，确保当前 expiresAt(2026-06-20) 仍在有效期内
    jest.useFakeTimers().setSystemTime(new Date('2026-06-10T00:00:00.000Z'));

    try {
      prismaService.store.findFirst.mockResolvedValue({ id: 18 });
      prismaService.storeMembershipProfile.upsert.mockResolvedValue({
        id: 3,
        storeId: 18,
        currentPlanId: 'monthly',
        startsAt: new Date('2026-05-01T00:00:00.000Z'),
        expiresAt: new Date('2026-06-20T00:00:00.000Z'),
        totalPoints: 0,
        availablePoints: 0,
      });
      prismaService.storePartner.findUnique.mockResolvedValue(null);
      prismaService.storeMembershipProfile.update.mockResolvedValue({
        id: 3,
        storeId: 18,
        currentPlanId: 'monthly',
        startsAt: new Date('2026-05-01T00:00:00.000Z'),
        expiresAt: new Date('2026-07-20T00:00:00.000Z'),
        totalPoints: 0,
        availablePoints: 0,
      });
      prismaService.storeMembershipOrder.create.mockResolvedValue({
        id: 32,
        planId: 'monthly',
        planName: '月度会员',
        amount: 3800,
        pointsUsed: 0,
        beansUsed: 0,
        status: 'paid',
        paymentChannel: 'wechat',
        paymentOrderId: 'WX18123457',
        createdAt: new Date('2026-05-18T00:00:00.000Z'),
      });
      prismaService.storeMembershipOrder.findMany.mockResolvedValue([
        {
          id: 32,
          planId: 'monthly',
          planName: '月度会员',
          amount: 3800,
          pointsUsed: 0,
          beansUsed: 0,
          status: 'paid',
          paymentChannel: 'wechat',
          paymentOrderId: 'WX18123457',
          createdAt: new Date('2026-05-18T00:00:00.000Z'),
        },
      ]);

      const result = await purchaseOrder(user, {
        planId: 'monthly',
      });

      expect(prismaService.storeMembershipProfile.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            currentPlanId: 'monthly',
            expiresAt: new Date('2026-07-20T00:00:00.000Z'),
          }),
        }),
      );
      expect(result.profile.memberInfo.planId).toBe('monthly');
      expect(result.profile.memberInfo.expiredAt).toBe(
        new Date('2026-07-20T00:00:00.000Z').getTime(),
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it('purchaseOrder 购买低等级套餐时不覆盖当前高等级会员', async () => {
    // 冻结时间到 2026-06-10：当前季度会员 expiresAt=2026-08-20 必须仍在有效期内，
    // 才会走「降级只加时长、不覆盖档位」分支（否则用真实时钟会随时间失效）
    jest.useFakeTimers().setSystemTime(new Date('2026-06-10T00:00:00.000Z'));

    prismaService.store.findFirst.mockResolvedValue({ id: 18 });
    prismaService.storeMembershipProfile.upsert.mockResolvedValue({
      id: 3,
      storeId: 18,
      currentPlanId: 'quarterly',
      startsAt: new Date('2026-05-01T00:00:00.000Z'),
      expiresAt: new Date('2026-08-20T00:00:00.000Z'),
      totalPoints: 0,
      availablePoints: 0,
    });
    prismaService.storePartner.findUnique.mockResolvedValue(null);
    prismaService.storeMembershipProfile.update.mockResolvedValue({
      id: 3,
      storeId: 18,
      currentPlanId: 'quarterly',
      startsAt: new Date('2026-05-01T00:00:00.000Z'),
      expiresAt: new Date('2026-09-19T00:00:00.000Z'),
      totalPoints: 0,
      availablePoints: 0,
    });
    prismaService.storeMembershipOrder.create.mockResolvedValue({
      id: 33,
      planId: 'monthly',
      planName: '月度会员',
      amount: 3800,
      pointsUsed: 0,
      beansUsed: 0,
      status: 'paid',
      paymentChannel: 'wechat',
      paymentOrderId: 'WX18123458',
      createdAt: new Date('2026-05-18T00:00:00.000Z'),
    });
    prismaService.storeMembershipOrder.findMany.mockResolvedValue([
      {
        id: 33,
        planId: 'monthly',
        planName: '月度会员',
        amount: 3800,
        pointsUsed: 0,
        beansUsed: 0,
        status: 'paid',
        paymentChannel: 'wechat',
        paymentOrderId: 'WX18123458',
        createdAt: new Date('2026-05-18T00:00:00.000Z'),
      },
    ]);

    const result = await purchaseOrder(user, {
      planId: 'monthly',
    });

    expect(prismaService.storeMembershipProfile.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          currentPlanId: 'quarterly',
          expiresAt: new Date('2026-09-19T00:00:00.000Z'),
        }),
      }),
    );
    expect(result.profile.memberInfo.planId).toBe('quarterly');
    expect(result.order.planId).toBe('monthly');
  });

  it('purchaseOrder ages会员购买月度会员后保持 ages 并叠加天数', async () => {
    await expectAgesPurchaseKeepsMaskedPlan({
      planId: 'monthly',
      planName: '月度会员',
      durationDays: 30,
      orderId: 34,
      amount: 4200,
      paymentOrderId: 'WX18123459',
      bonusPoints: 0,
    });
  });

  it('purchaseOrder ages会员购买季度会员后保持 ages 并叠加天数', async () => {
    await expectAgesPurchaseKeepsMaskedPlan({
      planId: 'quarterly',
      planName: '季度会员',
      durationDays: 90,
      orderId: 35,
      amount: 10800,
      paymentOrderId: 'WX18123460',
      bonusPoints: 300,
    });
  });

  it('purchaseOrder ages会员购买年度会员后保持 ages 并叠加天数', async () => {
    await expectAgesPurchaseKeepsMaskedPlan({
      planId: 'yearly',
      planName: '年度会员',
      durationDays: 360,
      orderId: 36,
      amount: 39800,
      paymentOrderId: 'WX18123461',
      bonusPoints: 1500,
    });
  });

  it('purchaseOrder 请求纯利豆但当前不可抵扣时抛错', async () => {
    prismaService.store.findFirst.mockResolvedValue({ id: 18 });
    prismaService.storeMembershipProfile.upsert.mockResolvedValue({
      id: 3,
      storeId: 18,
      currentPlanId: null,
      startsAt: null,
      expiresAt: null,
      totalPoints: 0,
      availablePoints: 0,
    });
    prismaService.storePartner.findUnique.mockResolvedValue(null);

    await expect(
      purchaseOrder(user, {
        planId: 'monthly',
        useBeans: 10,
      }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  // ── 已开通子账号功能的门店：月 / 季硬拦截 + 首购锁定价结算 ────────────────

  /** 档案：有效年度会员 + 子账号配额 2（口径 enabled = pulseSubAccountQuota > 0） */
  const stubActiveSubAccountYearlyProfile = (): void => {
    const dayMs = 24 * 60 * 60 * 1000;
    prismaService.storeMembershipProfile.findUnique.mockResolvedValue({
      currentPlanId: 'yearly',
      startsAt: new Date(Date.now() - 30 * dayMs),
      expiresAt: new Date(Date.now() + 30 * dayMs),
      subAccountQuota: 0,
      pulseSubAccountQuota: 2,
    });
  };

  const stubPurchasableStore = (): void => {
    prismaService.store.findFirst.mockResolvedValue({ id: 18 });
    prismaService.storeMembershipProfile.upsert.mockResolvedValue({
      id: 3,
      storeId: 18,
      currentPlanId: 'yearly',
      startsAt: new Date('2026-05-01T00:00:00.000Z'),
      expiresAt: new Date('2027-05-01T00:00:00.000Z'),
      totalPoints: 0,
      availablePoints: 0,
    });
    prismaService.storePartner.findUnique.mockResolvedValue(null);
    prismaService.storeMembershipProfile.update.mockResolvedValue({
      id: 3,
      storeId: 18,
      currentPlanId: 'yearly',
      startsAt: new Date('2026-05-01T00:00:00.000Z'),
      expiresAt: new Date('2028-05-01T00:00:00.000Z'),
      totalPoints: 0,
      availablePoints: 0,
    });
    prismaService.storeMembershipOrder.create.mockResolvedValue({
      id: 41,
      planId: 'yearly',
      planName: '年度会员',
      amount: 58800,
      pointsUsed: 0,
      beansUsed: 0,
      status: 'paid',
      paymentChannel: 'wechat',
      paymentOrderId: 'WX18130001',
      createdAt: new Date('2026-06-10T00:00:00.000Z'),
    });
  };

  it('previewOrder 已开通子账号功能时拒绝月度 / 季度，放行年度', async () => {
    stubPurchasableStore();
    stubActiveSubAccountYearlyProfile();

    await expect(
      service.previewOrder(user, { planId: 'monthly' }),
    ).rejects.toThrow(SUB_ACCOUNT_PLAN_BLOCKED_MESSAGE);
    await expect(
      service.previewOrder(user, { planId: 'quarterly' }),
    ).rejects.toThrow(SUB_ACCOUNT_PLAN_BLOCKED_MESSAGE);

    await expect(
      service.previewOrder(user, { planId: 'yearly' }),
    ).resolves.toMatchObject({ planPrice: 39800 });
  });

  it('previewOrder 按「配置价 + 子账号加价」定价，成交价不参与', async () => {
    stubPurchasableStore();
    stubActiveSubAccountYearlyProfile();
    prismaService.storeMembershipLockedPrice.findMany.mockResolvedValue([
      {
        planId: 'yearly',
        price: 58800,
        subAccountAmount: 15000,
        subAccountCount: 2,
      },
    ]);

    // 39800 + 15000 = 54800（成交价 58800 只记账）
    await expect(
      service.previewOrder(user, { planId: 'yearly' }),
    ).resolves.toMatchObject({ planPrice: 54800, finalAmount: 54800 });
  });

  it('purchaseOrder 已开通子账号功能时拒绝月度 / 季度且不落单', async () => {
    stubPurchasableStore();
    stubActiveSubAccountYearlyProfile();

    await expect(purchaseOrder(user, { planId: 'monthly' })).rejects.toThrow(
      SUB_ACCOUNT_PLAN_BLOCKED_MESSAGE,
    );
    await expect(purchaseOrder(user, { planId: 'quarterly' })).rejects.toThrow(
      SUB_ACCOUNT_PLAN_BLOCKED_MESSAGE,
    );

    expect(prismaService.storeMembershipOrder.create).not.toHaveBeenCalled();
  });

  it('purchaseOrder 按「配置价 + 子账号加价」成交并写入首购快照', async () => {
    stubPurchasableStore();
    stubActiveSubAccountYearlyProfile();
    prismaService.storeMembershipLockedPrice.findMany.mockResolvedValue([
      {
        planId: 'yearly',
        price: 58800,
        subAccountAmount: 15000,
        subAccountCount: 2,
      },
    ]);

    const result = await purchaseOrder(user, { planId: 'yearly' });

    expect(prismaService.storeMembershipOrder.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          planId: 'yearly',
          // 39800 + 15000 = 54800；成交价 58800 不参与定价
          originalAmount: 54800,
          amount: 54800,
        }),
      }),
    );
    expect(result.order.planId).toBe('yearly');

    // 首次成交价快照：source=purchase + skipDuplicates 保证「已存在不覆盖」
    expect(
      prismaService.storeMembershipLockedPrice.createMany,
    ).toHaveBeenCalledWith({
      data: [
        {
          storeId: 18,
          planId: 'yearly',
          price: 54800,
          subAccountAmount: null,
          subAccountCount: null,
          source: 'purchase',
          dealLockedAt: expect.any(Date) as unknown as Date,
        },
      ],
      skipDuplicates: true,
    });
  });

  it('续费时若快照含子账号数量但配额缺失，按快照补齐配额', async () => {
    stubPurchasableStore();
    stubActiveSubAccountYearlyProfile();
    prismaService.storeMembershipLockedPrice.findMany.mockResolvedValue([
      {
        planId: 'yearly',
        price: 58800,
        subAccountAmount: 15000,
        subAccountCount: 2,
      },
    ]);
    prismaService.storeMembershipLockedPrice.findUnique.mockResolvedValue({
      dealLockedAt: new Date('2026-05-01T00:00:00.000Z'),
      subAccountCount: 2,
    });

    await purchaseOrder(user, { planId: 'yearly' });

    expect(
      storeSubAccountService.provisionQuotaFromDealSnapshot,
    ).toHaveBeenCalledWith(
      prismaService,
      18,
      2,
      '会员续费按成交快照补齐子账号额度',
    );
  });

  it('purchaseOrder 成交价已存在（createMany 命中重复返回 0）时同样按标准定价', async () => {
    stubPurchasableStore();
    stubActiveSubAccountYearlyProfile();
    prismaService.storeMembershipLockedPrice.findMany.mockResolvedValue([
      { planId: 'yearly', price: 58800 },
    ]);
    prismaService.storeMembershipLockedPrice.createMany.mockResolvedValue({
      count: 0,
    });

    const result = await purchaseOrder(user, { planId: 'yearly' });

    expect(result.order.planId).toBe('yearly');
    expect(prismaService.storeMembershipOrder.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          // 按配置价结算，成交价 58800 不参与定价
          originalAmount: 39800,
          amount: 39800,
        }),
      }),
    );
  });

  it('purchaseOrder 同步等待推广奖励发放完成后才返回响应', async () => {
    stubPurchasableStore();
    stubActiveSubAccountYearlyProfile();
    prismaService.storeMembershipLockedPrice.findMany.mockResolvedValue([]);

    const trace: string[] = [];
    jest
      .spyOn(promoService, 'tryAwardPromoReward')
      .mockImplementation(async () => {
        trace.push('reward:start');
        // 让出宏任务：若是 fire-and-forget，purchaseOrder 会在 reward:end 之前返回
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 0);
        });
        trace.push('reward:end');
      });

    await purchaseOrder(user, { planId: 'yearly' });
    trace.push('order:return');

    expect(trace).toEqual(['reward:start', 'reward:end', 'order:return']);
  });

  it('推广奖励发放抛错时订单仍正常返回（仅告警，不阻断已支付订单）', async () => {
    stubPurchasableStore();
    stubActiveSubAccountYearlyProfile();
    prismaService.storeMembershipLockedPrice.findMany.mockResolvedValue([]);

    jest
      .spyOn(promoService, 'tryAwardPromoReward')
      .mockRejectedValue(new Error('promo db down'));

    const result = await purchaseOrder(user, { planId: 'yearly' });

    expect(result.order.planId).toBe('yearly');
    expect(result.order.status).toBe('paid');
  });
});
