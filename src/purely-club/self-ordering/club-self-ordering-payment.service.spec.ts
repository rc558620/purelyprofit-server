import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '../../prisma/prisma.service';
import { CacheInvalidatorService } from '../../redis/invalidator';
import type { AuthenticatedUser } from '../../purely-profit/auth/strategies/jwt.strategy';
import { ClubPaymentLockService } from '../payments/club-payment-lock.service';
import { ClubPaymentModeService } from '../payments/club-payment-mode.service';
import { ClubWechatJsapiService } from '../payments/club-wechat-jsapi.service';
import { ClubWechatOpenidService } from '../payments/club-wechat-openid.service';
import { ClubScanOrderingMarketingCustomerService } from '../scan-ordering/club-scan-ordering-marketing-customer.service';
import { ScanOrderingRealtimeService } from '../scan-ordering/scan-ordering-realtime.service';
import { SpaceSessionLivePreviewPublisherService } from '../../purely-profit/operations/spaces/space-session-live-preview-publisher.service';
import { ClubSelfOrderingPaymentService } from './club-self-ordering-payment.service';
import { ClubSelfOrderingPaymentRepository } from './club-self-ordering-payment.repository';
import { ClubSelfOrderingPaymentSettlementService } from './club-self-ordering-payment-settlement.service';
import { ClubSelfOrderingPaymentNotifierService } from './club-self-ordering-payment-notifier.service';
import { RedisService } from '../../redis/redis.service';
import { ClubSelfOrderingSessionBridgeService } from './club-self-ordering-session-bridge.service';

/**
 * 自助下单支付测试：
 * - 余额支付：条件扣减（balance >= 应付额）+ 乐观锁置为已支付 + 流水 + 商品写入空间账单
 * - 微信支付：在途拦截；openid 缺省返回空 paymentParams（供开发态兜底）
 * - 开发态确认：生产环境禁用；非生产直接落账且不扣余额
 */
describe('ClubSelfOrderingPaymentService', () => {
  let service: ClubSelfOrderingPaymentService;

  const prisma = {
    selfOrder: { findFirst: jest.fn() },
    selfOrderPaymentAttempt: {
      findFirst: jest.fn(),
      create: jest.fn(),
      updateMany: jest.fn(),
    },
    space: { findUnique: jest.fn(), findMany: jest.fn() },
    $transaction: jest.fn(),
  };

  /** 事务内客户端 mock */
  const tx = {
    // 顾客消费指标走 UPDATE ... RETURNING，返回一行模拟条件更新命中
    $queryRaw: jest
      .fn()
      .mockResolvedValue([
        { total_spent: 100, visit_count: 1, balance: 900, tier: 'regular' },
      ]),
    marketingCustomer: { updateMany: jest.fn() },
    selfOrder: { updateMany: jest.fn() },
    selfOrderPaymentAttempt: { updateMany: jest.fn(), upsert: jest.fn() },
    selfOrderBalanceTransaction: { upsert: jest.fn() },
  };

  const config = { get: jest.fn() };
  /** 支付模式裁决桩：默认处于测试模式，允许跳过真实扣款 */
  const paymentMode = {
    isManualConfirmPaidAllowed: jest.fn(
      (): Promise<boolean> => Promise.resolve(true),
    ),
  };
  const paymentLock = {
    withOrderLock: jest.fn((_key: string, cb: () => Promise<unknown>) => cb()),
  };
  const wechatJsapi = { createJsapiPaymentParams: jest.fn() };
  const marketingCustomer = { resolveActiveCustomer: jest.fn() };
  const sessionBridge = {
    lockActiveSessionForSelfOrder: jest.fn().mockResolvedValue({ storeId: 1 }),
    appendPaidItemsToSession: jest.fn(),
  };
  const realtimeService = {
    publishSelfOrderCreated: jest.fn(),
    publishSelfOrderStatusChanged: jest.fn(),
  };
  const livePreviewPublisher = {
    publishForSession: jest.fn().mockResolvedValue(undefined),
  };

  const user = { id: 100 } as unknown as AuthenticatedUser;

  const pendingOrder = {
    id: 1,
    orderNo: 'SF-1',
    storeId: 1,
    sessionId: 42,
    spaceId: 7,
    status: 'pending_payment',
    paymentStatus: 'unpaid',
    payableAmount: 1600,
    version: 0,
    createdAt: new Date(),
    items: [
      {
        id: 11,
        productId: '101',
        productName: '可口可乐',
        categoryName: '酒水饮料',
        salePrice: 800,
        costPrice: 300,
        quantity: 2,
      },
    ],
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    config.get.mockReturnValue('development');
    paymentMode.isManualConfirmPaidAllowed.mockResolvedValue(true);
    prisma.selfOrder.findFirst.mockResolvedValue(pendingOrder);
    prisma.selfOrderPaymentAttempt.findFirst.mockResolvedValue(null);
    prisma.selfOrderPaymentAttempt.create.mockResolvedValue({});
    prisma.selfOrderPaymentAttempt.updateMany.mockResolvedValue({ count: 1 });
    prisma.$transaction.mockImplementation(
      (callback: (client: unknown) => Promise<unknown>) => callback(tx),
    );
    marketingCustomer.resolveActiveCustomer.mockResolvedValue({
      id: 55,
      balance: 5000,
    });
    prisma.space.findUnique.mockResolvedValue({ name: 'A03' });
    prisma.space.findMany.mockResolvedValue([{ id: 7, name: 'A03' }]);
    tx.marketingCustomer.updateMany.mockResolvedValue({ count: 1 });
    tx.selfOrder.updateMany.mockResolvedValue({ count: 1 });
    tx.selfOrderPaymentAttempt.upsert.mockResolvedValue({});
    tx.selfOrderPaymentAttempt.updateMany.mockResolvedValue({ count: 1 });
    tx.selfOrderBalanceTransaction.upsert.mockResolvedValue({});
    sessionBridge.appendPaidItemsToSession.mockResolvedValue(undefined);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ClubSelfOrderingPaymentService,
        { provide: PrismaService, useValue: prisma },
        { provide: ConfigService, useValue: config },
        { provide: ClubPaymentModeService, useValue: paymentMode },
        { provide: ClubPaymentLockService, useValue: paymentLock },
        { provide: ClubWechatJsapiService, useValue: wechatJsapi },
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
        {
          provide: ClubScanOrderingMarketingCustomerService,
          useValue: marketingCustomer,
        },
        {
          provide: ClubSelfOrderingSessionBridgeService,
          useValue: sessionBridge,
        },
        { provide: ScanOrderingRealtimeService, useValue: realtimeService },
        {
          provide: SpaceSessionLivePreviewPublisherService,
          useValue: livePreviewPublisher,
        },
        {
          provide: RedisService,
          useValue: {
            getClient: jest.fn().mockReturnValue({
              set: jest.fn().mockResolvedValue('OK'),
            }),
          },
        },
        {
          // 支付落账后需要失效空间读侧缓存（会话快照/列表/看板）
          provide: CacheInvalidatorService,
          useValue: {
            invalidateSpacesReadCaches: jest.fn().mockResolvedValue(undefined),
          },
        },
        // 抽离出的协作类使用真实实现，底层依赖仍是上面的 mock，断言不变
        ClubSelfOrderingPaymentRepository,
        ClubSelfOrderingPaymentSettlementService,
        ClubSelfOrderingPaymentNotifierService,
      ],
    }).compile();
    service = module.get<ClubSelfOrderingPaymentService>(
      ClubSelfOrderingPaymentService,
    );
  });

  describe('余额支付', () => {
    it('支付成功：条件扣减余额并以乐观锁置为已支付', async () => {
      await service.createBalancePayment(user, 1);

      // 扣款走同一条带 balance >= 1600 / status = active 的原子 UPDATE ... RETURNING
      expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
      const params = tx.$queryRaw.mock.calls[0].slice(1) as unknown[];
      expect(params).toContain(-1600);
      expect(params).toContain(55);
      expect(tx.selfOrder.updateMany).toHaveBeenCalledWith({
        where: {
          id: 1,
          version: 0,
          paymentStatus: 'unpaid',
        },
        data: expect.objectContaining({
          paymentStatus: 'paid',
          paidAmount: 1600,
          version: { increment: 1 },
        }),
      });
    });

    it('支付成功：写入余额流水并把商品写入空间账单', async () => {
      await service.createBalancePayment(user, 1);

      expect(tx.selfOrderBalanceTransaction.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { orderId_type: { orderId: 1, type: 'payment' } },
        }),
      );
      expect(sessionBridge.appendPaidItemsToSession).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({
          sessionId: 42,
          orderNo: 'SF-1',
        }),
      );
      // 落账成功后广播商家端新订单通知（purelyProfit 右下角弹窗数据源）
      expect(realtimeService.publishSelfOrderCreated).toHaveBeenCalledWith(
        expect.objectContaining({
          storeId: 1,
          orderNo: 'SF-1',
          sessionId: 42,
          spaceId: 7,
          spaceName: 'A03',
          amountFen: 1600,
        }),
      );
      // 事务提交后推送空间会话最新实时预览
      expect(livePreviewPublisher.publishForSession).toHaveBeenCalledWith(42, {
        force: true,
      });
    });

    it('扣款事务后订单摘要回读与广播/预览并行发起（摘要不等待广播完成）', async () => {
      const deps = service as unknown as {
        notifier: { broadcastOrderPaid: (id: number) => Promise<void> };
        paymentRepository: {
          findOrderSummary: (
            ...args: unknown[]
          ) => Promise<Record<string, unknown>>;
        };
      };
      let resolveBroadcast!: () => void;
      let summaryStarted = false;
      const summaryResult = { id: 1, paymentStatus: 'paid' };
      const broadcastSpy = jest
        .spyOn(deps.notifier, 'broadcastOrderPaid')
        .mockImplementation(
          () =>
            new Promise<void>((res) => {
              resolveBroadcast = res;
            }),
        );
      const summarySpy = jest
        .spyOn(deps.paymentRepository, 'findOrderSummary')
        .mockImplementation(() => {
          summaryStarted = true;
          return Promise.resolve(summaryResult);
        });

      try {
        const pending = service.createBalancePayment(user, 1);
        await new Promise((resolve) => setImmediate(resolve));
        expect(broadcastSpy).toHaveBeenCalledTimes(1);
        expect(summaryStarted).toBe(true);
        resolveBroadcast();
        await expect(pending).resolves.toBe(summaryResult);
      } finally {
        broadcastSpy.mockRestore();
        summarySpy.mockRestore();
      }
    });

    it('扣款已提交后广播/房账预览推送失败：不向上抛 500，返回支付结果并记录 error 日志', async () => {
      const deps = service as unknown as {
        notifier: { broadcastOrderPaid: (id: number) => Promise<void> };
        paymentRepository: {
          findOrderSummary: (
            ...args: unknown[]
          ) => Promise<Record<string, unknown>>;
        };
        logger: { error: (msg: string) => void };
      };
      const summaryResult = { id: 1, paymentStatus: 'paid' };
      const broadcastSpy = jest
        .spyOn(deps.notifier, 'broadcastOrderPaid')
        .mockRejectedValueOnce(new Error('Redis 抖动'));
      const summarySpy = jest
        .spyOn(deps.paymentRepository, 'findOrderSummary')
        .mockResolvedValueOnce(summaryResult);
      const loggerSpy = jest.spyOn(deps.logger, 'error').mockImplementation();
      livePreviewPublisher.publishForSession.mockRejectedValueOnce(
        new Error('预览推送失败'),
      );

      try {
        await expect(service.createBalancePayment(user, 1)).resolves.toBe(
          summaryResult,
        );
        expect(summarySpy).toHaveBeenCalledTimes(1);
        expect(loggerSpy).toHaveBeenCalledTimes(2);
      } finally {
        broadcastSpy.mockRestore();
        summarySpy.mockRestore();
        loggerSpy.mockRestore();
      }
    });

    it('余额不足时拒绝支付', async () => {
      // RETURNING 返回空 = 余额条件未命中
      tx.$queryRaw.mockResolvedValueOnce([]);

      await expect(service.createBalancePayment(user, 1)).rejects.toThrow(
        ConflictException,
      );
      expect(tx.selfOrder.updateMany).not.toHaveBeenCalled();
      expect(sessionBridge.appendPaidItemsToSession).not.toHaveBeenCalled();
      expect(livePreviewPublisher.publishForSession).not.toHaveBeenCalled();
    });

    it('订单状态已变化时不重复落账', async () => {
      tx.selfOrder.updateMany.mockResolvedValue({ count: 0 });

      await expect(service.createBalancePayment(user, 1)).rejects.toThrow(
        '订单状态已变化，请刷新后重试',
      );
      expect(sessionBridge.appendPaidItemsToSession).not.toHaveBeenCalled();
    });

    it('订单不存在时拒绝', async () => {
      prisma.selfOrder.findFirst.mockResolvedValue(null);

      await expect(service.createBalancePayment(user, 1)).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('微信支付', () => {
    it('存在在途支付尝试时拒绝重复发起', async () => {
      prisma.selfOrderPaymentAttempt.findFirst.mockResolvedValue({ id: 9 });

      await expect(
        service.createWechatPayment(user, 1, 'openid-1'),
      ).rejects.toThrow(ConflictException);
      expect(wechatJsapi.createJsapiPaymentParams).not.toHaveBeenCalled();
    });

    it('超过存活时限的旧在途尝试会被回收，允许重新发起支付', async () => {
      wechatJsapi.createJsapiPaymentParams.mockResolvedValue({
        timeStamp: '1',
        nonceStr: 'n',
        package: 'prepay_id=wx2',
        signType: 'RSA',
        paySign: 's',
      });
      // 回收后不存在在途尝试（旧尝试已被 updateMany 置为 failed）
      prisma.selfOrderPaymentAttempt.findFirst.mockResolvedValue(null);

      const result = await service.createWechatPayment(user, 1, 'openid-1');

      // 回收调用：只清理 createdAt 早于 5 分钟阈值的在途记录
      expect(prisma.selfOrderPaymentAttempt.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            orderId: 1,
            status: { in: ['pending', 'paying', 'created'] },
            createdAt: { lt: expect.any(Date) },
          }),
          data: expect.objectContaining({ status: 'failed' }),
        }),
      );
      // 重新发起成功，拿到新支付参数
      expect(wechatJsapi.createJsapiPaymentParams).toHaveBeenCalled();
      expect(result.paymentParams).toEqual(
        expect.objectContaining({ package: 'prepay_id=wx2' }),
      );
    });

    it('openid 缺省时不调用微信下单，返回空支付参数', async () => {
      const result = await service.createWechatPayment(user, 1);

      expect(wechatJsapi.createJsapiPaymentParams).not.toHaveBeenCalled();
      expect(result.paymentParams).toBeUndefined();
      expect(result.merchantPaymentNo).toContain('SF-1-');
      // 记录一条 pending 尝试，供开发态确认时置为成功
      expect(prisma.selfOrderPaymentAttempt.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: 'pending', amountFen: 1600 }),
        }),
      );
    });

    it('传入 openid 时下单并返回支付参数', async () => {
      wechatJsapi.createJsapiPaymentParams.mockResolvedValue({
        timeStamp: '1',
        nonceStr: 'n',
        package: 'prepay_id=wx1',
        signType: 'RSA',
        paySign: 's',
      });

      const result = await service.createWechatPayment(user, 1, 'openid-1');

      expect(wechatJsapi.createJsapiPaymentParams).toHaveBeenCalledWith(
        expect.objectContaining({
          storeId: 1,
          amountFen: 1600,
          openid: 'openid-1',
        }),
      );
      expect(result.paymentParams).toEqual(
        expect.objectContaining({ package: 'prepay_id=wx1' }),
      );
    });

    it('微信下单失败时把支付尝试置为 failed', async () => {
      wechatJsapi.createJsapiPaymentParams.mockRejectedValue(
        new Error('微信下单失败'),
      );

      await expect(
        service.createWechatPayment(user, 1, 'openid-1'),
      ).rejects.toThrow('微信下单失败');
      expect(prisma.selfOrderPaymentAttempt.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: 'failed' }),
        }),
      );
    });
  });

  describe('开发态确认支付', () => {
    it('真实支付模式下禁用（含生产环境）', async () => {
      paymentMode.isManualConfirmPaidAllowed.mockResolvedValue(false);

      await expect(service.confirmPaidForDevelopment(user, 1)).rejects.toThrow(
        ForbiddenException,
      );
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('测试模式下直接落账且不扣余额', async () => {
      await service.confirmPaidForDevelopment(user, 1);

      expect(tx.marketingCustomer.updateMany).not.toHaveBeenCalled();
      expect(tx.selfOrderBalanceTransaction.upsert).not.toHaveBeenCalled();
      // 落账与写入空间账单仍然执行，保证流程与真实支付一致
      expect(tx.selfOrder.updateMany).toHaveBeenCalled();
      expect(sessionBridge.appendPaidItemsToSession).toHaveBeenCalled();
      expect(livePreviewPublisher.publishForSession).toHaveBeenCalledWith(42, {
        force: true,
      });
    });
  });
});
