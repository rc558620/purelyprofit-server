import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import type { AuthenticatedUser } from '../../purely-profit/auth/strategies/jwt.strategy';
import { PrismaService } from '../../prisma/prisma.service';
import { AlertService } from '../../shared/alert/alert.service';
import { Money } from '../../shared/money.utils';
import { RedisService } from '../../redis/redis.service';
import { CacheInvalidatorService } from '../../redis/invalidator';
import type { ClubCurrentContext } from '../stores/club-stores.types';
import { ClubMemberLevelsService } from '../member/member-levels/club-member-levels.service';
import { ClubMemberProfileService } from '../member/member-profile/club-member-profile.service';
import { ClubOrderDraftsService } from './club-order-drafts.service';
import { ClubOrderIdempotencyService } from '../shared/club-order-idempotency.service';
import { ClubOrderPreviewService } from './club-order-preview.service';
import { ClubOrderPromotionsService } from './club-order-promotions.service';
import { ClubOrderServiceContextService } from './club-order-service-context.service';
import { ClubOrderServiceCreationService } from './club-order-service-creation.service';
import { ClubOrderServicePaymentService } from './club-order-service-payment.service';
import { ClubOrderWechatVerifyService } from './club-order-wechat-verify.service';
import { ClubOrderServiceQueryService } from './club-order-service-query.service';
import { ClubOrderSettlementService } from './club-order-settlement.service';
import { ClubOrdersService } from './club-orders.service';
import { ClubPrepayAttemptService } from '../payments/club-prepay-attempt.service';
import { ClubWechatJsapiService } from '../payments/club-wechat-jsapi.service';
import { ClubWechatOpenidService } from '../payments/club-wechat-openid.service';
import { ClubPaymentModeService } from '../payments/club-payment-mode.service';
import { MembershipDowngradeService } from '../../purely-profit/member/platform-membership/membership-downgrade.service';
import { ClubPaymentLockService } from '../payments/club-payment-lock.service';
import { ClubPromotionRepository } from '../shared/club-promotion.repository';
import { ClubNewCustomerQuotaService } from '../shared/club-new-customer-quota.service';

describe('ClubOrdersService', () => {
  let service: ClubOrdersService;

  const prismaService = {
    $transaction: jest.fn(),
    // 顾客消费指标走 UPDATE ... RETURNING，返回一行模拟条件更新命中
    $queryRaw: jest.fn().mockResolvedValue([
      {
        total_spent: 101900,
        visit_count: 2,
        balance: 50100,
        tier: 'regular',
      },
    ]),
    marketingCustomer: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    marketingProduct: {
      findFirst: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    marketingPromotion: {
      findFirst: jest.fn(),
      findMany: jest.fn(),
      updateMany: jest.fn(),
    },
    marketingConsumption: {
      create: jest.fn(),
      count: jest.fn(),
      // 首单资格改为 LIMIT 1 存在性查询：findFirst 命中即「已有消费」
      findFirst: jest.fn(),
    },
    member: {
      findFirst: jest.fn(),
    },
    marketingMemberLevelSetting: {
      findUnique: jest.fn(),
    },
    marketingPointsRecord: {
      create: jest.fn(),
    },
  };

  const clubMemberProfileService = {
    getSnapshotByStoreAndPhone: jest.fn(),
    getSnapshotByStoreIdentity: jest.fn(),
  };

  const clubMemberLevelsService = {
    resolveCurrentLevelConfig: jest.fn(),
  };

  const configService = {
    get: jest.fn((key: string) => {
      const configMap: Record<string, boolean> = {
        'club.manualConfirmPaidEnabled': true,
      };
      return configMap[key];
    }),
  };

  /** 支付模式裁决桩：默认处于测试模式，允许跳过真实扣款 */
  const clubPaymentModeService = {
    isManualConfirmPaidAllowed: jest.fn(
      (): Promise<boolean> => Promise.resolve(true),
    ),
  };

  const clubOrderPreviewService = {
    previewServiceOrder: jest.fn(),
  };

  const alertService = { send: jest.fn() };

  const clubOrderDraftsService = {
    createDraft: jest.fn(),
    getDraft: jest.fn(),
    getDraftByOrderId: jest.fn(),
    markPaid: jest.fn(),
    toOrderStatusResponse: jest.fn(),
    toServiceOrderResponse: jest.fn(),
  };

  const clubOrderIdempotencyService = {
    normalizeKey: jest.fn(),
    findOrderNo: jest.fn(),
    reserve: jest.fn(),
    release: jest.fn(),
  };

  const cacheInvalidatorService = {
    invalidateMarketingOverview: jest.fn(),
    invalidateMarketingCustomerDerived: jest.fn(),
    invalidateMembersDerived: jest.fn(),
  };

  const clubWechatJsapiService = {
    createJsapiPaymentParams: jest.fn(),
  };

  // 默认「未过期」，不拦截会员专区购买；需要验证拦截的用例自行覆盖
  const downgradeService = {
    assertStoreCanOrder: jest.fn().mockResolvedValue(undefined),
  };

  const clubPaymentLockService = {
    acquireLock: jest.fn().mockResolvedValue(true),
    releaseLock: jest.fn().mockResolvedValue(undefined),
  };

  const clubPromotionRepository = {
    loadActivePromotions: jest.fn().mockResolvedValue([]),
  };

  const user: AuthenticatedUser = {
    id: 201,
    email: 'club_phone_13800138000@purelyprofit.local',
    phone: '13800138000',
    name: '俱乐部用户',
    createdAt: new Date('2026-05-12T00:00:00.000Z'),
    updatedAt: new Date('2026-05-13T00:00:00.000Z'),
    lastActiveAt: null,
    accountScope: 'purely_club',
    currentMembership: null,
  };

  const wechatUser: AuthenticatedUser = {
    id: 301,
    email: 'club_wechat_oOPENID123@purelyprofit.local',
    phone: 'club_wechat:oOPENID123',
    name: '微信昵称',
    createdAt: new Date('2026-05-12T00:00:00.000Z'),
    updatedAt: new Date('2026-05-13T00:00:00.000Z'),
    lastActiveAt: null,
    accountScope: 'purely_club',
    currentMembership: null,
  };

  const currentContext: ClubCurrentContext = {
    user,
    store: {
      id: 11,
      name: '望京旗舰店',
      address: '北京市朝阳区望京 SOHO T3 B1',
      businessMode: 'general' as const,
      memberCareEnabled: false,
      createdAt: new Date('2026-05-12T00:00:00.000Z'),
      updatedAt: new Date('2026-05-13T00:00:00.000Z'),
    },
  };

  const wechatCurrentContext: ClubCurrentContext = {
    user: wechatUser,
    store: {
      id: 11,
      name: '望京旗舰店',
      address: '北京市朝阳区望京 SOHO T3 B1',
      businessMode: 'general' as const,
      memberCareEnabled: false,
      createdAt: new Date('2026-05-12T00:00:00.000Z'),
      updatedAt: new Date('2026-05-13T00:00:00.000Z'),
    },
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    configService.get.mockImplementation((key: string) => {
      const configMap: Record<string, boolean> = {
        'club.manualConfirmPaidEnabled': true,
      };
      return configMap[key];
    });
    clubPaymentModeService.isManualConfirmPaidAllowed.mockResolvedValue(true);
    // 默认不带幂等键；需要幂等的用例自行覆盖 normalizeKey
    clubOrderIdempotencyService.normalizeKey.mockReturnValue(null);
    clubOrderIdempotencyService.findOrderNo.mockResolvedValue(null);
    clubOrderIdempotencyService.reserve.mockResolvedValue(null);
    clubOrderIdempotencyService.release.mockResolvedValue(undefined);
    prismaService.$transaction.mockImplementation(
      async (callback: (tx: typeof prismaService) => Promise<unknown>) =>
        callback(prismaService),
    );
    clubOrderDraftsService.toServiceOrderResponse.mockImplementation(
      (draft) => ({
        id: draft.id,
        orderNo: draft.orderNo,
        orderType: 'service',
        title: draft.title,
        amount: Money.fromDbCents(draft.amountFen).toOutputYuan(),
        paymentChannel: 'wechat',
        status: draft.status,
        createdAt: '2026-06-10T12:30:00.000Z',
        expiresAt: '2026-06-10T12:45:00.000Z',
        paidAt: draft.paidAtMs ? '2026-06-10T12:31:00.000Z' : null,
        paymentTransactionId: draft.paymentTransactionId,
        callbackReceivedAt: draft.callbackReceivedAtMs
          ? '2026-06-10T12:31:03.000Z'
          : null,
        paymentConfirmationSource: draft.paymentConfirmationSource,
        statusReason:
          draft.paymentConfirmationSource === 'wechat_callback'
            ? '微信支付回调已确认并完成落账'
            : draft.paymentConfirmationSource === 'manual_confirm_paid'
              ? '开发态 confirm-paid 已兜底确认支付'
              : '待支付，等待微信支付结果',
        productId: String(draft.metadata.productId),
        productName: draft.metadata.productName,
        originalAmount: Money.fromDbCents(
          draft.metadata.originalAmountFen,
        ).toOutputYuan(),
        discountAmount: Money.fromDbCents(
          draft.metadata.discountAmountFen,
        ).toOutputYuan(),
        promotionId: draft.metadata.promotionId
          ? String(draft.metadata.promotionId)
          : null,
        promotionType: draft.metadata.promotionType,
        discountRate: draft.metadata.discountRate,
        promotionTag: draft.metadata.promotionTag,
        paymentParams: {
          timeStamp: '1773556800',
          nonceStr: 'nonce',
          package: 'prepay_id=club_SV123',
          signType: 'RSA',
          paySign: 'SIGN',
        },
      }),
    );
    clubOrderDraftsService.toOrderStatusResponse.mockReturnValue({
      id: 'SV123',
      orderNo: 'SV123',
      orderType: 'service',
      title: '购买黄金焕肤疗程',
      amount: 499,
      paymentChannel: 'wechat',
      status: 'pending',
      createdAt: '2026-06-10T12:30:00.000Z',
      expiresAt: '2026-06-10T12:45:00.000Z',
      paidAt: null,
      paymentTransactionId: null,
      callbackReceivedAt: null,
      paymentConfirmationSource: null,
      statusReason: '待支付，等待微信支付结果',
    });
    prismaService.marketingConsumption.findFirst.mockResolvedValue(null);
    prismaService.marketingPromotion.findMany.mockResolvedValue([]);
    clubPromotionRepository.loadActivePromotions.mockResolvedValue([]);
    // 默认无会员折扣
    clubMemberProfileService.getSnapshotByStoreAndPhone.mockResolvedValue(null);
    clubMemberProfileService.getSnapshotByStoreIdentity.mockResolvedValue(null);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ClubOrderPromotionsService,
        ClubOrderServiceContextService,
        ClubOrderServiceCreationService,
        ClubOrderServiceQueryService,
        ClubOrderServicePaymentService,
        ClubOrderSettlementService,
        ClubOrdersService,
        // 微信侧核对服务在本 spec 中不参与断言，只满足 DI 装配
        {
          provide: ClubOrderWechatVerifyService,
          useValue: { verifyAndSettle: jest.fn() },
        },
        { provide: PrismaService, useValue: prismaService },
        { provide: AlertService, useValue: alertService },
        // 首单资格的「已有消费」长 TTL 缓存：本 spec 一律按未命中处理
        {
          provide: RedisService,
          useValue: {
            get: jest.fn().mockResolvedValue(null),
            set: jest.fn().mockResolvedValue(undefined),
          },
        },
        { provide: ClubOrderPreviewService, useValue: clubOrderPreviewService },
        { provide: ConfigService, useValue: configService },
        {
          provide: ClubPaymentModeService,
          useValue: clubPaymentModeService,
        },
        { provide: ClubOrderDraftsService, useValue: clubOrderDraftsService },
        {
          // 默认「不带幂等键」：既有用例保持原行为
          provide: ClubOrderIdempotencyService,
          useValue: clubOrderIdempotencyService,
        },
        { provide: CacheInvalidatorService, useValue: cacheInvalidatorService },
        { provide: ClubWechatJsapiService, useValue: clubWechatJsapiService },
        {
          // 显式传入优先，未传时回 null（等价于「查不到 openid」）
          provide: ClubWechatOpenidService,
          useValue: {
            resolveOpenid: jest.fn(
              (_userId: number, explicitOpenid?: string | null) =>
                Promise.resolve(explicitOpenid ?? null),
            ),
          },
        },
        { provide: ClubPaymentLockService, useValue: clubPaymentLockService },
        // 按需取参的共享编排：本 spec 只断言建单链路，取参走独立用例
        {
          provide: ClubPrepayAttemptService,
          useValue: { createPaymentParams: jest.fn() },
        },
        { provide: MembershipDowngradeService, useValue: downgradeService },
        {
          provide: ClubPromotionRepository,
          useValue: clubPromotionRepository,
        },
        {
          provide: ClubMemberProfileService,
          useValue: clubMemberProfileService,
        },
        { provide: ClubMemberLevelsService, useValue: clubMemberLevelsService },
        // 新客额度桩：默认放行且扣减成功，不干扰既有下单断言
        {
          provide: ClubNewCustomerQuotaService,
          useValue: {
            assertAvailableForOrder: jest.fn().mockResolvedValue(true),
            consumeForOrder: jest.fn().mockResolvedValue({
              consumed: false,
              remaining: 0,
            }),
            consumeWithinOrderTransaction: jest
              .fn()
              .mockResolvedValue({ consumed: false, remaining: 0 }),
          },
        },
      ],
    }).compile();

    service = module.get<ClubOrdersService>(ClubOrdersService);
  });

  it('createServiceOrder 创建服务购买订单草稿并返回支付参数', async () => {
    prismaService.marketingCustomer.findFirst.mockResolvedValue({ id: 36 });
    prismaService.marketingProduct.findFirst.mockResolvedValue({
      id: 18,
      name: '黄金焕肤疗程',
      price: 49900,
      originalPrice: 68800,
      image: 'https://cdn.example.com/products/18.png',
      stock: 20,
    });
    clubOrderDraftsService.createDraft.mockResolvedValue(createServiceDraft());

    await expect(
      service.createServiceOrder(currentContext, {
        storeId: 11,
        productId: 18,
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        id: 'SV123',
        productId: '18',
        productName: '黄金焕肤疗程',
        amount: 499,
      }),
    );
    expect(clubOrderDraftsService.createDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        user,
        orderType: 'service',
        storeId: 11,
        storeName: '望京旗舰店',
        customerId: 36,
        title: '购买黄金焕肤疗程',
        amountFen: 49900,
        metadata: {
          productId: 18,
          productName: '黄金焕肤疗程',
          // 未指定支付方式时按微信固化，避免历史链路被当成余额支付二次扣款
          paymentMethod: 'wechat',
          originalAmountFen: 68800,
          coverImage: 'https://cdn.example.com/products/18.png',
          memberBaselineFen: 49900,
          promotionId: null,
          promotionType: null,
          discountRate: null,
          discountAmountFen: 0,
          promotionDiscountAmountFen: 0,
          totalReduceFen: 0,
          promotionTag: null,
          pointsDeductFen: 0,
          pointsUsed: 0,
          quantity: 1,
        },
      }),
    );
  });

  it('createServiceOrder 会员 8 折时按折后价创建订单草稿', async () => {
    // 会员快照存在，等级配置 discountRate = 0.8
    clubMemberProfileService.getSnapshotByStoreAndPhone.mockResolvedValue({
      memberId: 1,
      storeId: 11,
      balance: 200000,
      level: 'gold',
      points: 0,
      memberCode: 'MC001',
      joinDate: '2026-01-01',
      totalConsume: 100000,
    });
    clubMemberLevelsService.resolveCurrentLevelConfig.mockResolvedValue({
      level: 'gold',
      label: '黄金会员',
      color: '#b7862f',
      bgColor: '#fbf3df',
      requiredConsume: 0,
      discountRate: 0.8,
      benefits: ['8折会员专属价'],
    });

    prismaService.marketingCustomer.findFirst.mockResolvedValue({ id: 36 });
    prismaService.marketingProduct.findFirst.mockResolvedValue({
      id: 18,
      name: '黄金焕肤疗程',
      price: 49900,
      originalPrice: 68800,
      image: 'https://cdn.example.com/products/18.png',
      stock: 20,
    });

    // 竞争模型：无活动折扣时，最终价 = product.price = 49900
    const memberPriceDraft = {
      ...createServiceDraft(),
      amountFen: 49900,
      metadata: {
        ...createServiceDraft().metadata,
        discountAmountFen: 0,
        promotionDiscountAmountFen: 0,
      },
    };
    clubOrderDraftsService.createDraft.mockResolvedValue(memberPriceDraft);

    await expect(
      service.createServiceOrder(currentContext, {
        storeId: 11,
        productId: 18,
      }),
    ).resolves.toEqual(expect.objectContaining({ id: 'SV123', amount: 499 }));
    expect(clubOrderDraftsService.createDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        amountFen: 49900,
        metadata: expect.objectContaining({
          promotionId: null,
          promotionType: null,
          discountRate: null,
          discountAmountFen: 0,
          promotionDiscountAmountFen: 0,
          promotionTag: null,
        }),
      }),
    );
  });

  it('createServiceOrder 对微信登录用户使用稳定标识查顾客并走 JSAPI 下单', async () => {
    // 真实模式才会向微信预下单；测试模式会刻意跳过这一步（见下方测试模式用例）
    clubPaymentModeService.isManualConfirmPaidAllowed.mockResolvedValue(false);
    prismaService.marketingCustomer.findFirst.mockResolvedValue({
      id: 66,
      points: 300,
    });
    prismaService.marketingProduct.findFirst.mockResolvedValue({
      id: 18,
      name: '黄金焕肤疗程',
      price: 49900,
      originalPrice: 68800,
      image: 'https://cdn.example.com/products/18.png',
      stock: 20,
    });
    clubWechatJsapiService.createJsapiPaymentParams.mockResolvedValue({
      timeStamp: '1773556800',
      nonceStr: 'wx-nonce',
      package: 'prepay_id=club_SVWX123',
      signType: 'RSA',
      paySign: 'WX-SIGN',
    });
    clubOrderDraftsService.createDraft.mockResolvedValue({
      ...createServiceDraft(),
      id: 'SVWX123',
      orderNo: 'SVWX123',
      userId: 301,
      phone: 'club_wechat:oOPENID123',
      customerId: 66,
      paymentParams: {
        timeStamp: '1773556800',
        nonceStr: 'wx-nonce',
        package: 'prepay_id=club_SVWX123',
        signType: 'RSA',
        paySign: 'WX-SIGN',
      },
    });

    await expect(
      service.createServiceOrder(wechatCurrentContext, {
        storeId: 11,
        productId: 18,
        openid: 'oOPENID123',
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        id: 'SVWX123',
        productId: '18',
        productName: '黄金焕肤疗程',
      }),
    );
    // 顾客档案定位已收敛到 clubUserId 权威锚点（占位手机号不参与认人）
    expect(prismaService.marketingCustomer.findFirst).toHaveBeenCalledWith({
      where: {
        storeId: 11,
        clubUserId: 301,
        deletedAt: null,
      },
      select: {
        id: true,
      },
    });
    expect(
      clubWechatJsapiService.createJsapiPaymentParams,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        storeId: 11,
        description: '购买黄金焕肤疗程',
        amountFen: 49900,
        openid: 'oOPENID123',
      }),
    );
    expect(clubOrderDraftsService.createDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        user: wechatUser,
        customerId: 66,
        amountFen: 49900,
      }),
    );
  });

  it('createServiceOrder 命中首单优惠时按折后价创建订单草稿', async () => {
    prismaService.marketingCustomer.findFirst.mockResolvedValue({ id: 36 });
    prismaService.marketingProduct.findFirst.mockResolvedValue({
      id: 18,
      name: '黄金焕肤疗程',
      price: 49900,
      originalPrice: 68800,
      image: 'https://cdn.example.com/products/18.png',
      stock: 20,
    });
    clubPromotionRepository.loadActivePromotions.mockResolvedValue([
      {
        id: 88,
        name: '首单 7.5 折',
        type: 'first_order_discount',
        params: { discountRate: 75 },
      },
    ]);
    clubOrderDraftsService.createDraft.mockResolvedValue({
      ...createServiceDraft(),
      amountFen: 37425,
      metadata: {
        ...createServiceDraft().metadata,
        promotionId: 88,
        promotionType: 'first_order_discount',
        discountRate: 75,
        discountAmountFen: 12475,
        promotionDiscountAmountFen: 12475,
        promotionTag: '首单 7.5 折',
      },
    });

    await expect(
      service.createServiceOrder(currentContext, {
        storeId: 11,
        productId: 18,
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        amount: 374.25,
        discountAmount: 124.75,
        promotionId: '88',
        promotionType: 'first_order_discount',
        discountRate: 75,
      }),
    );
    expect(clubOrderDraftsService.createDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        user,
        orderType: 'service',
        storeId: 11,
        storeName: '望京旗舰店',
        customerId: 36,
        title: '购买黄金焕肤疗程',
        amountFen: 37425,
        metadata: expect.objectContaining({
          memberBaselineFen: 49900,
          promotionId: 88,
          promotionType: 'first_order_discount',
          discountRate: 75,
          discountAmountFen: 12475,
          promotionDiscountAmountFen: 12475,
          totalReduceFen: 0,
          promotionTag: '首单 7.5 折',
        }),
      }),
    );
  });

  it('createServiceOrder 活动折扣(7折)竞争胜出时按活动价创建订单草稿', async () => {
    // 会员 8 折
    clubMemberProfileService.getSnapshotByStoreAndPhone.mockResolvedValue({
      memberId: 1,
      storeId: 11,
      balance: 200000,
      level: 'gold',
      points: 0,
      memberCode: 'MC001',
      joinDate: '2026-01-01',
      totalConsume: 100000,
    });
    clubMemberLevelsService.resolveCurrentLevelConfig.mockResolvedValue({
      level: 'gold',
      label: '黄金会员',
      color: '#b7862f',
      bgColor: '#fbf3df',
      requiredConsume: 0,
      discountRate: 0.8,
      benefits: ['8折会员专属价'],
    });
    // 活动 7 折，直接基于 product.price 竞争
    clubPromotionRepository.loadActivePromotions.mockResolvedValue([
      {
        id: 99,
        name: '限时 7 折',
        type: 'discount',
        params: { discountRate: 70 },
      },
    ]);
    prismaService.marketingConsumption.findFirst.mockResolvedValue({ id: 901 });

    prismaService.marketingCustomer.findFirst.mockResolvedValue({ id: 36 });
    prismaService.marketingProduct.findFirst.mockResolvedValue({
      id: 18,
      name: '黄金焕肤疗程',
      price: 49900,
      originalPrice: 68800,
      image: null,
      stock: 5,
    });

    // 竞争模型：活动 7 折 → 49900 * 0.7 = 34930
    const stackedDraft = {
      ...createServiceDraft(),
      amountFen: 34930,
      metadata: {
        ...createServiceDraft().metadata,
        coverImage: null,
        memberBaselineFen: 49900,
        promotionId: 99,
        promotionType: 'discount' as const,
        discountRate: 70,
        discountAmountFen: 14970,
        promotionDiscountAmountFen: 14970,
        totalReduceFen: 0,
        promotionTag: '限时 7 折',
      },
    };
    clubOrderDraftsService.createDraft.mockResolvedValue(stackedDraft);

    await expect(
      service.createServiceOrder(currentContext, {
        storeId: 11,
        productId: 18,
      }),
    ).resolves.toEqual(expect.objectContaining({ id: 'SV123' }));
    // 活动折扣竞争胜出，最终价 34930
    expect(clubOrderDraftsService.createDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        amountFen: 34930,
        metadata: expect.objectContaining({
          promotionId: 99,
          promotionType: 'discount',
          discountRate: 70,
          memberBaselineFen: 49900,
          promotionDiscountAmountFen: 14970,
        }),
      }),
    );
  });

  it('createServiceOrder 活动折扣(8.5折)竞争胜出时按活动价创建订单草稿', async () => {
    // 会员 8 折
    clubMemberProfileService.getSnapshotByStoreAndPhone.mockResolvedValue({
      memberId: 1,
      storeId: 11,
      balance: 200000,
      level: 'gold',
      points: 0,
      memberCode: 'MC001',
      joinDate: '2026-01-01',
      totalConsume: 100000,
    });
    clubMemberLevelsService.resolveCurrentLevelConfig.mockResolvedValue({
      level: 'gold',
      label: '黄金会员',
      color: '#b7862f',
      bgColor: '#fbf3df',
      requiredConsume: 0,
      discountRate: 0.8,
      benefits: ['8折会员专属价'],
    });
    // 活动 8.5 折，直接基于 product.price 竞争
    clubPromotionRepository.loadActivePromotions.mockResolvedValue([
      {
        id: 100,
        name: '限时 8.5 折',
        type: 'discount',
        params: { discountRate: 85 },
      },
    ]);
    prismaService.marketingConsumption.findFirst.mockResolvedValue({ id: 901 });

    prismaService.marketingCustomer.findFirst.mockResolvedValue({ id: 36 });
    prismaService.marketingProduct.findFirst.mockResolvedValue({
      id: 18,
      name: '黄金焕肤疗程',
      price: 49900,
      originalPrice: 68800,
      image: null,
      stock: 5,
    });

    // 竞争模型：活动 8.5 折 → 49900 * 0.85 = 42415
    const stackedDraft = {
      ...createServiceDraft(),
      amountFen: 42415,
      metadata: {
        ...createServiceDraft().metadata,
        coverImage: null,
        memberBaselineFen: 49900,
        promotionId: 100,
        promotionType: 'discount' as const,
        discountRate: 85,
        discountAmountFen: 7485,
        promotionDiscountAmountFen: 7485,
        totalReduceFen: 0,
        promotionTag: '限时 8.5 折',
      },
    };
    clubOrderDraftsService.createDraft.mockResolvedValue(stackedDraft);

    await expect(
      service.createServiceOrder(currentContext, {
        storeId: 11,
        productId: 18,
      }),
    ).resolves.toEqual(expect.objectContaining({ id: 'SV123' }));
    // 活动折扣竞争胜出，最终价 42415
    expect(clubOrderDraftsService.createDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        amountFen: 42415,
        metadata: expect.objectContaining({
          promotionId: 100,
          promotionType: 'discount',
          discountRate: 85,
          memberBaselineFen: 49900,
          promotionDiscountAmountFen: 7485,
        }),
      }),
    );
  });

  it('createServiceOrder 满减优惠基于会员价叠加扣减', async () => {
    // 会员 8 折
    clubMemberProfileService.getSnapshotByStoreAndPhone.mockResolvedValue({
      memberId: 1,
      storeId: 11,
      balance: 200000,
      level: 'gold',
      points: 0,
      memberCode: 'MC001',
      joinDate: '2026-01-01',
      totalConsume: 100000,
    });
    clubMemberLevelsService.resolveCurrentLevelConfig.mockResolvedValue({
      level: 'gold',
      label: '黄金会员',
      color: '#b7862f',
      bgColor: '#fbf3df',
      requiredConsume: 0,
      discountRate: 0.8,
      benefits: ['8折会员专属价'],
    });
    // 满 200 减 30（threshold=20000, reduceAmount=3000）
    clubPromotionRepository.loadActivePromotions.mockResolvedValue([
      {
        id: 101,
        name: '满200减30',
        type: 'reduce',
        params: { threshold: 20000, reduceAmount: 3000 },
      },
    ]);
    prismaService.marketingConsumption.findFirst.mockResolvedValue({ id: 901 });

    prismaService.marketingCustomer.findFirst.mockResolvedValue({ id: 36 });
    prismaService.marketingProduct.findFirst.mockResolvedValue({
      id: 18,
      name: '黄金焕肤疗程',
      price: 49900,
      originalPrice: 68800,
      image: null,
      stock: 5,
    });

    // 竞争模型：无活动折扣，满减再减 3000 = 46900
    const memberPlusReduceDraft = {
      ...createServiceDraft(),
      amountFen: 46900,
      metadata: {
        ...createServiceDraft().metadata,
        coverImage: null,
        memberBaselineFen: 49900,
        discountAmountFen: 3000,
        promotionDiscountAmountFen: 0,
        totalReduceFen: 3000,
      },
    };
    clubOrderDraftsService.createDraft.mockResolvedValue(memberPlusReduceDraft);

    await expect(
      service.createServiceOrder(currentContext, {
        storeId: 11,
        productId: 18,
      }),
    ).resolves.toEqual(expect.objectContaining({ id: 'SV123' }));
    // 满减基于会员价叠加
    expect(clubOrderDraftsService.createDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        amountFen: 46900,
        metadata: expect.objectContaining({
          promotionId: null,
          promotionType: null,
          totalReduceFen: 3000,
          memberBaselineFen: 49900,
        }),
      }),
    );
  });

  it('createServiceOrder 数量>1 时活动优惠按数量计算、满减单次生效', async () => {
    // 会员 8 折
    clubMemberProfileService.getSnapshotByStoreAndPhone.mockResolvedValue({
      memberId: 1,
      storeId: 11,
      balance: 200000,
      level: 'gold',
      points: 0,
      memberCode: 'MC001',
      joinDate: '2026-01-01',
      totalConsume: 100000,
    });
    clubMemberLevelsService.resolveCurrentLevelConfig.mockResolvedValue({
      level: 'gold',
      label: '黄金会员',
      color: '#b7862f',
      bgColor: '#fbf3df',
      requiredConsume: 0,
      discountRate: 0.8,
      benefits: ['8折会员专属价'],
    });
    // 活动 7 折（单价优惠 14970）+ 满 200 减 30（订单级单次 3000）
    clubPromotionRepository.loadActivePromotions.mockResolvedValue([
      {
        id: 99,
        name: '限时 7 折',
        type: 'discount',
        params: { discountRate: 70 },
      },
      {
        id: 101,
        name: '满200减30',
        type: 'reduce',
        params: { threshold: 20000, reduceAmount: 3000 },
      },
    ]);
    prismaService.marketingConsumption.findFirst.mockResolvedValue({ id: 901 });

    prismaService.marketingCustomer.findFirst.mockResolvedValue({ id: 36 });
    prismaService.marketingProduct.findFirst.mockResolvedValue({
      id: 18,
      name: '黄金焕肤疗程',
      price: 49900,
      originalPrice: 68800,
      image: null,
      stock: 5,
    });

    // 竞争模型：活动 7 折 → 单价 34930；数量 3 → 满减前总额 104790；
    // 满减单次 3000 → 应付 101790，勾稽：49900×3 − (14970×3 + 3000) = 101790
    const quantityThreeDraft = {
      ...createServiceDraft(),
      amountFen: 101790,
      metadata: {
        ...createServiceDraft().metadata,
        coverImage: null,
        memberBaselineFen: 49900,
        promotionId: 99,
        promotionType: 'discount' as const,
        discountRate: 70,
        // 订单总优惠 = 单件活动优惠 14970 × 3 + 满减单次 3000 = 47910
        discountAmountFen: 47910,
        promotionDiscountAmountFen: 14970,
        totalReduceFen: 3000,
        promotionTag: '限时 7 折',
        quantity: 3,
      },
    };
    clubOrderDraftsService.createDraft.mockResolvedValue(quantityThreeDraft);

    await expect(
      service.createServiceOrder(currentContext, {
        storeId: 11,
        productId: 18,
        quantity: 3,
      }),
    ).resolves.toEqual(expect.objectContaining({ id: 'SV123' }));
    expect(clubOrderDraftsService.createDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        amountFen: 101790,
        metadata: expect.objectContaining({
          promotionId: 99,
          promotionType: 'discount',
          discountRate: 70,
          memberBaselineFen: 49900,
          promotionDiscountAmountFen: 14970,
          totalReduceFen: 3000,
          // 修复前为 14970 + 3000 = 17970（活动优惠欠乘数量）
          discountAmountFen: 47910,
          quantity: 3,
        }),
      }),
    );
  });

  it('createServiceOrder 在当前门店变化时抛出 BadRequestException', async () => {
    const contextWithDifferentStore: ClubCurrentContext = {
      ...currentContext,
      store: { ...currentContext.store, id: 12 },
    };

    await expect(
      service.createServiceOrder(contextWithDifferentStore, {
        storeId: 11,
        productId: 18,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(clubOrderDraftsService.createDraft).not.toHaveBeenCalled();
  });

  it('createServiceOrder 在商品不存在或库存不足时抛出 NotFoundException', async () => {
    prismaService.marketingCustomer.findFirst.mockResolvedValue({ id: 36 });
    prismaService.marketingProduct.findFirst.mockResolvedValue({
      id: 18,
      name: '黄金焕肤疗程',
      price: 49900,
      originalPrice: 68800,
      image: null,
      stock: 0,
    });

    await expect(
      service.createServiceOrder(currentContext, {
        storeId: 11,
        productId: 18,
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('createServiceOrder 幂等键命中时复用原草稿，不重复建单', async () => {
    const draft = createServiceDraft();
    clubOrderIdempotencyService.normalizeKey.mockReturnValue('idem-key-0001');
    clubOrderIdempotencyService.findOrderNo.mockResolvedValue(draft.orderNo);
    clubOrderDraftsService.getDraft.mockResolvedValue(draft);

    await expect(
      service.createServiceOrder(
        currentContext,
        { storeId: 11, productId: 18 },
        'idem-key-0001',
      ),
    ).resolves.toEqual(expect.objectContaining({ id: draft.orderNo }));

    // 双击的第二次请求不应再落草稿、也不应再占位扣额度
    expect(clubOrderDraftsService.createDraft).not.toHaveBeenCalled();
    expect(clubOrderIdempotencyService.reserve).not.toHaveBeenCalled();
  });

  it('getOrderStatus 读取当前用户的服务订单状态', async () => {
    clubOrderDraftsService.getDraft.mockResolvedValue(createServiceDraft());

    await expect(
      service.getOrderStatus(currentContext, 'SV123'),
    ).resolves.toEqual(
      expect.objectContaining({
        id: 'SV123',
        status: 'pending',
      }),
    );
    expect(clubOrderDraftsService.getDraft).toHaveBeenCalledWith(
      user,
      'SV123',
      'service',
    );
  });

  it('payOrderByBalance 只对余额支付草稿放行并真实扣款', async () => {
    const baseDraft = createServiceDraft();
    const draft = {
      ...baseDraft,
      metadata: { ...baseDraft.metadata, paymentMethod: 'balance' as const },
    };
    clubOrderDraftsService.getDraft.mockResolvedValue(draft);
    prismaService.marketingCustomer.findFirst.mockResolvedValueOnce({
      id: 36,
      balance: 100000,
      totalSpent: 52000,
    });
    prismaService.marketingProduct.findFirst.mockResolvedValueOnce({
      id: 18,
      stock: 20,
    });
    clubOrderDraftsService.markPaid.mockResolvedValue({
      ...draft,
      status: 'paid',
      paidAtMs: Date.now(),
    });

    await expect(
      service.payOrderByBalance(currentContext, 'SV123'),
    ).resolves.toEqual(expect.objectContaining({ id: 'SV123' }));

    // 余额支付入口不经过 confirm-paid 的模式闸门，但必须真实走扣款 SQL
    expect(prismaService.$queryRaw).toHaveBeenCalled();
    expect(clubOrderDraftsService.markPaid).toHaveBeenCalledWith(
      draft,
      undefined,
    );
  });

  it('createServiceOrderPaymentParams 拒绝已选择储值余额的订单', async () => {
    const draft = createServiceDraft();
    clubOrderDraftsService.getDraft.mockResolvedValue({
      ...draft,
      metadata: { ...draft.metadata, paymentMethod: 'balance' as const },
    });

    await expect(
      service.createServiceOrderPaymentParams(currentContext, draft.orderNo),
    ).rejects.toThrow('该订单已选择储值余额支付，不能发起微信支付');
  });

  it('payOrderByBalance 拒绝微信支付草稿，避免把微信单改成余额结算', async () => {
    clubOrderDraftsService.getDraft.mockResolvedValue(createServiceDraft());

    await expect(
      service.payOrderByBalance(currentContext, 'SV123'),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prismaService.$transaction).not.toHaveBeenCalled();
  });

  it('confirmOrderPaid 真实写入消费流水并更新顾客累计消费', async () => {
    const baseDraft = createServiceDraft();
    // 显式余额支付草稿：本用例校验的就是余额扣款链路
    const draft = {
      ...baseDraft,
      metadata: { ...baseDraft.metadata, paymentMethod: 'balance' as const },
    };
    clubOrderDraftsService.getDraft.mockResolvedValue(draft);
    prismaService.marketingCustomer.findFirst.mockResolvedValueOnce({
      id: 36,
      balance: 100000,
      totalSpent: 52000,
    });
    prismaService.marketingProduct.findFirst.mockResolvedValueOnce({
      id: 18,
      stock: 20,
    });
    clubOrderDraftsService.markPaid.mockResolvedValue({
      ...draft,
      status: 'paid',
      paidAtMs: Date.now(),
    });

    await expect(
      service.confirmOrderPaid(currentContext, 'SV123'),
    ).resolves.toEqual(
      expect.objectContaining({
        id: 'SV123',
        productId: '18',
        productName: '黄金焕肤疗程',
      }),
    );
    expect(prismaService.marketingConsumption.create).toHaveBeenCalledWith({
      data: {
        storeId: 11,
        customerId: 36,
        // BUG-3 修复：amount 应包含积分抵扣部分
        amount: 49900,
        balancePaid: 49900,
        pointsDeducted: 0,
        actualPointsDeducted: 0,
        payType: 'balance',
        itemsSummary: '黄金焕肤疗程',
        // 下单时未快照商品成本价（metadata.costPriceFen 为空）
        costAmount: null,
        promotionId: null,
        // 结算幂等键：同一订单重复落账会撞唯一索引并整体回滚
        orderNo: 'SV123',
      },
    });
    // BUG-1 修复后：余额扣减、累计消费与次数在同一条带 balance >= amountFen
    // 条件与 deleted_at 过滤的 UPDATE 内原子完成，等级按库内新值重算
    expect(prismaService.$queryRaw).toHaveBeenCalled();
    // BUG-2 修复后使用 stock >= quantity 条件并按 quantity 扣减库存
    expect(prismaService.marketingProduct.updateMany).toHaveBeenCalledWith({
      where: {
        id: 18,
        storeId: 11,
        stock: { gte: 1 },
      },
      data: {
        stock: { decrement: 1 },
      },
    });
    expect(
      cacheInvalidatorService.invalidateMarketingCustomerDerived,
    ).toHaveBeenCalledWith(11);
    expect(clubOrderDraftsService.markPaid).toHaveBeenCalledWith(draft, {
      paymentConfirmationSource: 'manual_confirm_paid',
    });
  });

  it('createServiceOrder 等级折扣胜出时按等级折后价参与满减建单（与预览规则同源）', async () => {
    clubMemberProfileService.getSnapshotByStoreIdentity.mockResolvedValue({
      customerId: 36,
      storeId: 11,
      level: 'gold',
      totalConsume: 100000,
    } as never);
    clubMemberLevelsService.resolveCurrentLevelConfig.mockResolvedValue({
      level: 'gold',
      discountRate: 0.8,
    } as never);
    clubPromotionRepository.loadActivePromotions.mockResolvedValue([
      {
        id: 101,
        name: '满200减30',
        type: 'reduce',
        params: { threshold: 20000, reduceAmount: 3000 },
      },
    ]);
    prismaService.marketingConsumption.findFirst.mockResolvedValue({ id: 901 });
    prismaService.marketingCustomer.findFirst.mockResolvedValue({ id: 36 });
    prismaService.marketingProduct.findFirst.mockResolvedValue({
      id: 18,
      name: '黄金焕肤疗程',
      price: 49900,
      originalPrice: 68800,
      image: null,
      stock: 5,
    });

    await service.createServiceOrder(currentContext, {
      storeId: 11,
      productId: 18,
      usePoints: false,
    });

    // 等级折后单价 round(49900×0.8)=39920，整单满减前总额 39920≥20000 减 3000 → 36920
    expect(clubOrderDraftsService.createDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        amountFen: 36920,
        metadata: expect.objectContaining({
          memberBaselineFen: 49900,
          memberWins: true,
        }),
      }),
    );
  });

  it('confirmOrderPaid 活动核销统计只累计折扣自身优惠、不混入整单满减金额', async () => {
    const baseDraft = createServiceDraft();
    const draft = {
      ...baseDraft,
      metadata: {
        ...baseDraft.metadata,
        promotionId: 88,
        promotionDiscountAmountFen: 500,
        quantity: 2,
        discountAmountFen: 3800, // 含 2800 满减的旧混合口径，不再计入折扣活动
        totalReduceFen: 2800,
      },
    };
    clubOrderDraftsService.getDraft.mockResolvedValue(draft);
    prismaService.marketingCustomer.findFirst.mockResolvedValueOnce({
      id: 36,
      balance: 100000,
      totalSpent: 52000,
    });
    prismaService.marketingProduct.findFirst.mockResolvedValueOnce({
      id: 18,
      stock: 20,
    });
    clubOrderDraftsService.markPaid.mockResolvedValue({
      ...draft,
      status: 'paid',
      paidAtMs: Date.now(),
    });

    await service.confirmOrderPaid(currentContext, 'SV123');

    // totalDiscount 只累加活动自身优惠 500×2 = 1000，不含满减 2800
    expect(prismaService.marketingPromotion.updateMany).toHaveBeenCalledWith({
      where: { id: 88, storeId: 11 },
      data: {
        usageCount: { increment: 1 },
        totalDiscount: { increment: 1000 },
      },
    });
  });

  it('confirmOrderPaid 会员等级折扣胜出（活动被覆盖）时不给折扣活动记核销统计', async () => {
    const baseDraft = createServiceDraft();
    const draft = {
      ...baseDraft,
      metadata: {
        ...baseDraft.metadata,
        promotionId: 88,
        promotionDiscountAmountFen: 500,
        quantity: 1,
        memberWins: true,
      },
    };
    clubOrderDraftsService.getDraft.mockResolvedValue(draft);
    prismaService.marketingCustomer.findFirst.mockResolvedValueOnce({
      id: 36,
      balance: 100000,
      totalSpent: 52000,
    });
    prismaService.marketingProduct.findFirst.mockResolvedValueOnce({
      id: 18,
      stock: 20,
    });
    clubOrderDraftsService.markPaid.mockResolvedValue({
      ...draft,
      status: 'paid',
      paidAtMs: Date.now(),
    });

    await service.confirmOrderPaid(currentContext, 'SV123');

    expect(prismaService.marketingPromotion.updateMany).not.toHaveBeenCalled();
  });

  it('confirmOrderPaid 命中首单优惠时写入活动关联并回写统计', async () => {
    const draft = {
      ...createServiceDraft(),
      amountFen: 37425,
      metadata: {
        ...createServiceDraft().metadata,
        promotionId: 88,
        promotionType: 'first_order_discount' as const,
        discountRate: 75,
        discountAmountFen: 12475,
        promotionDiscountAmountFen: 12475,
        promotionTag: '首单 7.5 折',
      },
    };
    clubOrderDraftsService.getDraft.mockResolvedValue(draft);
    prismaService.marketingCustomer.findFirst.mockResolvedValueOnce({
      id: 36,
      balance: 100000,
      totalSpent: 52000,
    });
    prismaService.marketingProduct.findFirst.mockResolvedValueOnce({
      id: 18,
      stock: 20,
    });
    clubOrderDraftsService.markPaid.mockResolvedValue({
      ...draft,
      status: 'paid',
      paidAtMs: Date.now(),
    });

    await service.confirmOrderPaid(currentContext, 'SV123');

    expect(prismaService.marketingConsumption.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        amount: 37425,
        promotionId: 88,
      }),
    });
    expect(prismaService.marketingPromotion.updateMany).toHaveBeenCalledWith({
      where: {
        id: 88,
        storeId: 11,
      },
      data: {
        usageCount: { increment: 1 },
        totalDiscount: { increment: 12475 },
      },
    });
  });

  it('confirmOrderPaidByCallback 对微信登录用户订单也能完成消费落账', async () => {
    const draft = {
      ...createServiceDraft(),
      id: 'SVWX123',
      orderNo: 'SVWX123',
      userId: 301,
      phone: 'club_wechat:oOPENID123',
      customerId: 66,
    };
    clubOrderDraftsService.getDraftByOrderId.mockResolvedValue(draft);
    prismaService.marketingCustomer.findFirst.mockResolvedValueOnce({
      id: 66,
      balance: 90000,
      totalSpent: 120000,
    });
    prismaService.marketingProduct.findFirst.mockResolvedValueOnce({
      id: 18,
      stock: 12,
    });
    clubOrderDraftsService.markPaid.mockResolvedValue({
      ...draft,
      status: 'paid',
      paidAtMs: 1773558660000,
      paymentTransactionId: 'wx_txn_wechat_001',
      callbackReceivedAtMs: 1773558663000,
      paymentConfirmationSource: 'wechat_callback',
    });

    await expect(
      service.confirmOrderPaidByCallback('SVWX123', {
        amountFen: 49900,
        transactionId: 'wx_txn_wechat_001',
        paidAtMs: 1773558660000,
        callbackReceivedAtMs: 1773558663000,
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        id: 'SVWX123',
        paymentConfirmationSource: 'wechat_callback',
      }),
    );
    expect(prismaService.marketingConsumption.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        storeId: 11,
        customerId: 66,
        amount: 49900,
        balancePaid: 0,
        payType: 'wechat',
      }),
    });
    // 微信支付的钱在渠道侧已收讫：落账只记台账/指标，不得再扣储值余额
    expect(clubOrderDraftsService.markPaid).toHaveBeenCalledWith(draft, {
      paymentConfirmationSource: 'wechat_callback',
      paymentTransactionId: 'wx_txn_wechat_001',
      paidAtMs: 1773558660000,
      callbackReceivedAtMs: 1773558663000,
    });
  });

  it('confirmOrderPaid 在真实支付模式下拒绝调用', async () => {
    // 切换到真实支付模式：跳过微信扣款的兜底入口必须整体失效（生产环境等同）
    clubPaymentModeService.isManualConfirmPaidAllowed.mockResolvedValue(false);

    await expect(
      service.confirmOrderPaid(currentContext, 'SV123'),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(clubOrderDraftsService.getDraft).not.toHaveBeenCalled();
  });

  it('Redis 未写回时从已提交消费流水恢复首笔微信流水，并对第二笔告警', async () => {
    const draft = createServiceDraft();
    clubOrderDraftsService.getDraftByOrderId.mockResolvedValue(draft);
    prismaService.marketingCustomer.findFirst.mockResolvedValueOnce({
      id: 36,
      balance: 0,
      totalSpent: 49900,
    });
    prismaService.marketingProduct.findFirst.mockResolvedValueOnce({
      id: 18,
      stock: 20,
    });
    prismaService.marketingConsumption.create.mockRejectedValueOnce(
      Object.assign(new Error('unique violation'), {
        code: 'P2002',
        meta: {
          modelName: 'MarketingConsumption',
          driverAdapterError: {
            cause: { constraint: { fields: ['order_no'] } },
          },
        },
      }),
    );
    prismaService.marketingConsumption.findFirst.mockResolvedValueOnce({
      paymentTransactionId: 'wx-original',
    });
    clubOrderDraftsService.markPaid.mockImplementationOnce((saved) =>
      Promise.resolve({
        ...saved,
        status: 'paid',
      }),
    );

    await expect(
      service.confirmOrderPaidByCallback(draft.orderNo, {
        amountFen: draft.amountFen,
        transactionId: 'wx-later',
        paidAtMs: Date.now(),
        callbackReceivedAtMs: Date.now(),
      }),
    ).resolves.toMatchObject({ paymentTransactionId: 'wx-original' });
    expect(prismaService.marketingConsumption.findFirst).toHaveBeenCalledWith({
      where: { orderNo: draft.orderNo },
      select: { paymentTransactionId: true },
    });
    expect(prismaService.marketingProduct.updateMany).not.toHaveBeenCalled();
    expect(prismaService.$queryRaw).not.toHaveBeenCalled();
    expect(alertService.send).toHaveBeenCalledWith(
      expect.objectContaining({
        suppressKey: `club-service-duplicate-paid:${draft.orderNo}:wx-later`,
      }),
    );
  });

  it('confirmOrderPaidByCallback 校验金额后驱动回调落账', async () => {
    const draft = createServiceDraft();
    clubOrderDraftsService.getDraftByOrderId.mockResolvedValue(draft);
    prismaService.marketingCustomer.findFirst.mockResolvedValueOnce({
      id: 36,
      balance: 100000,
      totalSpent: 52000,
    });
    prismaService.marketingProduct.findFirst.mockResolvedValueOnce({
      id: 18,
      stock: 20,
    });
    clubOrderDraftsService.markPaid.mockResolvedValue({
      ...draft,
      status: 'paid',
      paidAtMs: 1773558660000,
      paymentTransactionId: 'wx_txn_002',
      callbackReceivedAtMs: 1773558663000,
      paymentConfirmationSource: 'wechat_callback',
    });

    await expect(
      service.confirmOrderPaidByCallback('SV123', {
        amountFen: 49900,
        transactionId: 'wx_txn_002',
        paidAtMs: 1773558660000,
        callbackReceivedAtMs: 1773558663000,
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        id: 'SV123',
        paymentConfirmationSource: 'wechat_callback',
      }),
    );
    expect(clubOrderDraftsService.getDraftByOrderId).toHaveBeenCalledWith(
      'SV123',
      'service',
    );
  });

  it('confirmOrderPaidByCallback 在金额不一致时抛出 BadRequestException', async () => {
    clubOrderDraftsService.getDraftByOrderId.mockResolvedValue(
      createServiceDraft(),
    );

    await expect(
      service.confirmOrderPaidByCallback('SV123', {
        amountFen: 49901,
        transactionId: 'wx_txn_002',
        paidAtMs: 1773558660000,
        callbackReceivedAtMs: 1773558663000,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('截止前付款、回调晚到的服务订单仍要落账', async () => {
    // 本地按「读草稿的时刻」判过期，钱却是截止前收的：不能因为回调晚到就永久不落账
    const draft = { ...createServiceDraft(), status: 'expired' as const };
    clubOrderDraftsService.getDraftByOrderId.mockResolvedValue(draft);
    prismaService.marketingCustomer.findFirst.mockResolvedValueOnce({
      id: 36,
      balance: 0,
      totalSpent: 52000,
    });
    prismaService.marketingProduct.findFirst.mockResolvedValueOnce({
      id: 18,
      stock: 20,
    });
    clubOrderDraftsService.markPaid.mockResolvedValue({
      ...draft,
      status: 'paid',
      paymentConfirmationSource: 'wechat_callback',
    });

    await expect(
      service.confirmOrderPaidByCallback('SV123', {
        amountFen: 49900,
        transactionId: 'wx_txn_late',
        paidAtMs: Date.now() - 60_000,
        callbackReceivedAtMs: Date.now(),
      }),
    ).resolves.toMatchObject({ status: 'paid' });
    expect(prismaService.marketingConsumption.create).toHaveBeenCalled();
  });

  it('余额支付入口不能把已过期订单重新激活（豁免只给微信回调）', async () => {
    clubOrderDraftsService.getDraft.mockResolvedValue({
      ...createServiceDraft(),
      status: 'expired' as const,
      metadata: {
        ...createServiceDraft().metadata,
        paymentMethod: 'balance',
      },
    });

    await expect(
      service.payOrderByBalance(currentContext, 'SV123'),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prismaService.$transaction).not.toHaveBeenCalled();
  });

  it('confirmOrderPaid 对已支付订单直接返回，不重复落账', async () => {
    const draft = {
      ...createServiceDraft(),
      status: 'paid',
      paidAtMs: Date.now(),
    };
    clubOrderDraftsService.getDraft.mockResolvedValue(draft);

    await expect(
      service.confirmOrderPaid(currentContext, 'SV123'),
    ).resolves.toEqual(
      expect.objectContaining({
        id: 'SV123',
      }),
    );
    expect(prismaService.$transaction).not.toHaveBeenCalled();
    expect(clubOrderDraftsService.markPaid).not.toHaveBeenCalled();
  });
});

function createServiceDraft() {
  return {
    id: 'SV123',
    orderNo: 'SV123',
    orderType: 'service' as const,
    status: 'pending' as const,
    storeId: 11,
    storeName: '望京旗舰店',
    userId: 201,
    phone: '13800138000',
    customerId: 36,
    title: '购买黄金焕肤疗程',
    amountFen: 49900,
    paymentChannel: 'wechat' as const,
    createdAtMs: Date.now(),
    expiresAtMs: Date.now() + 900000,
    paidAtMs: null,
    paymentTransactionId: null,
    callbackReceivedAtMs: null,
    paymentConfirmationSource: null,
    failureReason: null,
    paymentParams: {
      timeStamp: '1773556800',
      nonceStr: 'nonce',
      package: 'prepay_id=club_SV123',
      signType: 'RSA',
      paySign: 'SIGN',
    },
    metadata: {
      productId: 18,
      productName: '黄金焕肤疗程',
      originalAmountFen: 68800,
      coverImage: 'https://cdn.example.com/products/18.png',
      memberBaselineFen: 49900,
      promotionId: null,
      promotionType: null,
      discountRate: null,
      discountAmountFen: 0,
      promotionDiscountAmountFen: 0,
      totalReduceFen: 0,
      promotionTag: null,
      pointsDeductFen: 0,
      pointsUsed: 0,
      quantity: 1,
    },
  };
}
