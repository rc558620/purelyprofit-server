// 自助订单支付链路回归测试：回调重复收款留痕止重试、并发发起防重、余额重试幂等、会话已结账收款兜底
import { Test, TestingModule } from '@nestjs/testing';
import type { AuthenticatedUser } from '../../purely-profit/auth/strategies/jwt.strategy';
import { PrismaService } from '../../prisma/prisma.service';
import { CacheInvalidatorService } from '../../redis/invalidator';
import { RedisService } from '../../redis/redis.service';
import { ClubPaymentLockService } from '../payments/club-payment-lock.service';
import { ClubPaymentModeService } from '../payments/club-payment-mode.service';
import { ClubWechatJsapiService } from '../payments/club-wechat-jsapi.service';
import { ClubWechatOpenidService } from '../payments/club-wechat-openid.service';
import { ClubScanOrderingMarketingCustomerService } from '../scan-ordering/club-scan-ordering-marketing-customer.service';
import { ScanOrderingRealtimeService } from '../scan-ordering/scan-ordering-realtime.service';
import { SpaceSessionLivePreviewPublisherService } from '../../purely-profit/operations/spaces/space-session-live-preview-publisher.service';
import { debitCustomerBalance } from '../payments/club-balance-settlement.utils';
import { ClubSelfOrderingSessionBridgeService } from './club-self-ordering-session-bridge.service';
import { ClubSelfOrderingPaymentService } from './club-self-ordering-payment.service';
import { ClubSelfOrderingPaymentRepository } from './club-self-ordering-payment.repository';
import { ClubSelfOrderingPaymentSettlementService } from './club-self-ordering-payment-settlement.service';
import { ClubSelfOrderingPaymentNotifierService } from './club-self-ordering-payment-notifier.service';

jest.mock('../payments/club-balance-settlement.utils', () => ({
  debitCustomerBalance: jest.fn(),
}));
jest.mock('../../purely-profit/goods/inventory/inventory-stock.write', () => ({
  applyInventoryDeductionsInTransaction: jest.fn().mockResolvedValue(undefined),
}));

const debitMock = debitCustomerBalance as jest.Mock;
const user = { id: 100 } as unknown as AuthenticatedUser;

const makeOrderRow = (overrides: Record<string, unknown> = {}) => ({
  id: 1,
  orderNo: 'SF100',
  storeId: 1,
  sessionId: 42,
  spaceId: 7,
  clubUserId: 100,
  remark: null,
  itemTotalAmount: 1600,
  payableAmount: 1600,
  paidAmount: 0,
  paymentStatus: 'unpaid',
  version: 0,
  paidAt: null,
  createdAt: new Date(),
  items: [
    {
      id: 11,
      productId: '101',
      productName: '可口可乐',
      categoryName: '酒水',
      salePrice: 800,
      costPrice: 300,
      quantity: 2,
      specSignature: null,
      specs: [],
    },
  ],
  ...overrides,
});

/** 基于内存行状态的异步互斥锁（不依赖 .then 链，真实验证调用方是否使用 withOrderLock） */
const buildSerialLock = () => {
  let locked = false;
  const queue: Array<() => void> = [];
  const acquire = async (): Promise<void> => {
    if (!locked) {
      locked = true;
      return;
    }
    await new Promise<void>((resolve) => queue.push(resolve));
    locked = true;
  };
  return jest.fn(async (_key: string, cb: () => Promise<unknown>) => {
    await acquire();
    try {
      return await cb();
    } finally {
      locked = false;
      queue.shift()?.();
    }
  });
};

async function buildPaymentModule(attempts?: Array<Record<string, unknown>>) {
  const statefulOrder = { current: makeOrderRow() };
  const tx = {
    $queryRaw: jest.fn((strings: TemplateStringsArray) =>
      Promise.resolve(
        strings.join(' ').includes('FROM space_sessions')
          ? [{ id: 42, storeId: 1, status: 'active' }]
          : [
              {
                total_spent: 100,
                visit_count: 1,
                balance: 900,
                tier: 'regular',
              },
            ],
      ),
    ),
    marketingCustomer: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    selfOrder: {
      updateMany: jest.fn(() => {
        statefulOrder.current.paymentStatus = 'paid';
        statefulOrder.current.version += 1;
        return Promise.resolve({ count: 1 });
      }),
    },
    selfOrderPaymentAttempt: {
      update: jest.fn().mockResolvedValue({}),
      upsert: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    selfOrderBalanceTransaction: { upsert: jest.fn().mockResolvedValue({}) },
    spaceSessionItem: {
      findFirst: jest.fn().mockResolvedValue(null),
      aggregate: jest.fn().mockResolvedValue({ _max: { sortOrder: 0 } }),
      createMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    spaceSession: { update: jest.fn().mockResolvedValue({}) },
  };

  const prisma = {
    selfOrder: {
      findUnique: jest.fn().mockResolvedValue({ orderNo: 'SF100' }),
      findFirst: jest.fn(({ where }: { where: { paymentStatus?: string } }) => {
        const o = statefulOrder.current;
        if (where.paymentStatus && o.paymentStatus !== where.paymentStatus) {
          return Promise.resolve(null);
        }
        return Promise.resolve(o);
      }),
    },
    selfOrderPaymentAttempt: {
      findFirst: jest.fn(
        ({ where }: { where?: { status?: { in?: string[] } } }) => {
          const list = attempts ?? [];
          const found = list.find((a) =>
            where?.status?.in
              ? where.status.in.includes(a.status as string)
              : true,
          );
          return Promise.resolve(found ?? null);
        },
      ),
      create: jest.fn(({ data }: { data: Record<string, unknown> }) => {
        attempts?.push({ ...data, createdAt: new Date() });
        return Promise.resolve(data);
      }),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    space: {
      findUnique: jest.fn().mockResolvedValue({ name: 'A03' }),
      findMany: jest.fn().mockResolvedValue([{ id: 7, name: 'A03' }]),
    },
    $transaction: jest.fn((cb: (client: unknown) => Promise<unknown>) =>
      cb(tx),
    ),
  };

  const moduleRef: TestingModule = await Test.createTestingModule({
    providers: [
      ClubSelfOrderingPaymentService,
      { provide: PrismaService, useValue: prisma },
      {
        provide: ClubPaymentModeService,
        useValue: {
          isManualConfirmPaidAllowed: jest.fn().mockResolvedValue(true),
        },
      },
      {
        provide: ClubPaymentLockService,
        useValue: { withOrderLock: buildSerialLock() },
      },
      {
        provide: ClubWechatJsapiService,
        useValue: {
          createJsapiPaymentParams: jest.fn().mockResolvedValue({
            timeStamp: '1',
            nonceStr: 'n',
            package: 'prepay_id=wx1',
            signType: 'RSA',
            paySign: 's',
          }),
        },
      },
      {
        provide: ClubWechatOpenidService,
        useValue: {
          resolveOpenid: jest.fn().mockResolvedValue('openid-1'),
        },
      },
      {
        provide: ClubScanOrderingMarketingCustomerService,
        useValue: {
          resolveActiveCustomer: jest.fn().mockResolvedValue({ id: 55 }),
        },
      },
      ClubSelfOrderingSessionBridgeService,
      {
        provide: ScanOrderingRealtimeService,
        useValue: {
          publishSelfOrderCreated: jest.fn(),
          publishSelfOrderStatusChanged: jest.fn(),
        },
      },
      {
        provide: SpaceSessionLivePreviewPublisherService,
        useValue: { publishForSession: jest.fn().mockResolvedValue(undefined) },
      },
      {
        provide: RedisService,
        useValue: {
          getClient: () => ({ set: jest.fn().mockResolvedValue('OK') }),
        },
      },
      {
        provide: CacheInvalidatorService,
        useValue: {
          invalidateSpacesReadCaches: jest.fn().mockResolvedValue(undefined),
        },
      },
      ClubSelfOrderingPaymentRepository,
      ClubSelfOrderingPaymentSettlementService,
      ClubSelfOrderingPaymentNotifierService,
    ],
  }).compile();

  return {
    service: moduleRef.get(ClubSelfOrderingPaymentService),
    tx,
    prisma,
    statefulOrder,
  };
}

describe('自助订单支付回归（精简后）', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    debitMock.mockResolvedValue(undefined);
  });
  it('B1 余额已支付后迟到的微信成功回调：记录 transactionId 与待退款、正常返回止重试、不重复入房账', async () => {
    const { service, tx } = await buildPaymentModule();
    const repo = service['paymentRepository'];
    const settleSpy = jest.spyOn(
      service['settlementService'],
      'settlePaidOrder',
    );
    jest.spyOn(repo, 'findAttemptByMerchantPaymentNo').mockResolvedValue({
      id: 9,
      orderId: 1,
      amountFen: 1600,
      status: 'created',
    });
    jest.spyOn(repo, 'loadSettlementContext').mockResolvedValue({
      paymentAttempt: {
        id: 9,
        amountFen: 1600,
        status: 'created',
        transactionId: null,
      },
      order: makeOrderRow({ paymentStatus: 'paid', version: 1 }) as never,
    });
    const res = await service.confirmOrderPaidByCallback('SF100-LATE', {
      amountFen: 1600,
      transactionId: 'wx-tx-late-001',
      paidAtMs: 1,
      callbackReceivedAtMs: Date.now(),
    });
    expect(res.status).toBe('paid');
    expect(tx.selfOrderPaymentAttempt.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'succeeded',
          transactionId: 'wx-tx-late-001',
          failureReason: expect.stringContaining('退款'),
        }),
      }),
    );
    expect(settleSpy).not.toHaveBeenCalled();
  });
  it('B1b 同一笔微信回调已成功且已记录 transactionId 时重投：幂等短路不写库', async () => {
    const { service, tx } = await buildPaymentModule();
    const repo = service['paymentRepository'];
    jest.spyOn(repo, 'findAttemptByMerchantPaymentNo').mockResolvedValue({
      id: 9,
      orderId: 1,
      amountFen: 1600,
      status: 'succeeded',
    });
    jest.spyOn(repo, 'loadSettlementContext').mockResolvedValue({
      paymentAttempt: {
        id: 9,
        amountFen: 1600,
        status: 'succeeded',
        transactionId: 'wx-tx-already',
      },
      order: makeOrderRow({ paymentStatus: 'paid', version: 1 }) as never,
    });
    const res = await service.confirmOrderPaidByCallback('SF100-OK', {
      amountFen: 1600,
      transactionId: 'wx-tx-already',
      paidAtMs: 1,
      callbackReceivedAtMs: Date.now(),
    });
    expect(res.status).toBe('paid');
    expect(tx.selfOrderPaymentAttempt.update).not.toHaveBeenCalled();
  });
  it('B3 并发发起微信支付时订单锁互斥拦截：只创建 1 笔支付尝试，另一笔明确提示处理中', async () => {
    const attempts: Array<Record<string, unknown>> = [];
    const { service, prisma } = await buildPaymentModule(attempts);
    const results = await Promise.allSettled([
      service.createWechatPayment(user, 1, 'openid-1'),
      service.createWechatPayment(user, 1, 'openid-1'),
    ]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(
      results.filter(
        (r) =>
          r.status === 'rejected' &&
          String(r.reason?.message).includes('支付请求正在处理中'),
      ),
    ).toHaveLength(1);
    expect(prisma.selfOrderPaymentAttempt.create).toHaveBeenCalledTimes(1);
  });

  it('B5 余额已扣成功但响应超时后重试：幂等返回已支付摘要，不报 404、不重复扣款', async () => {
    const { service, statefulOrder } = await buildPaymentModule();
    const first = await service.createBalancePayment(user, 1);
    expect(statefulOrder.current.paymentStatus).toBe('paid');
    debitMock.mockClear();

    const second = await service.createBalancePayment(user, 1);

    expect(debitMock).not.toHaveBeenCalled();
    expect(second.paymentStatus).toBe('paid');
    expect(second.id).toBe(first.id);
  });

  it('B6 微信已扣款但房间已结账无法入房账：正常提交记录待退款流水止重投，不抛错', async () => {
    const { service, tx } = await buildPaymentModule();
    jest
      .spyOn(service['paymentRepository'], 'findAttemptByMerchantPaymentNo')
      .mockResolvedValue({
        id: 9,
        orderId: 1,
        amountFen: 1600,
        status: 'created',
      });
    jest
      .spyOn(service['paymentRepository'], 'loadSettlementContext')
      .mockResolvedValue({
        paymentAttempt: {
          id: 9,
          amountFen: 1600,
          status: 'created',
          transactionId: null,
        },
        order: makeOrderRow({ paymentStatus: 'unpaid' }) as never,
      });
    (tx.$queryRaw as jest.Mock).mockImplementation(
      (strings: TemplateStringsArray) =>
        Promise.resolve(
          strings.join(' ').includes('FROM space_sessions')
            ? [{ id: 42, status: 'settled' }]
            : [{ total_spent: 100 }],
        ),
    );
    const settleSpy = jest.spyOn(
      service['settlementService'],
      'settlePaidOrder',
    );

    const res = await service.confirmOrderPaidByCallback('SF100-ROOM-SETTLED', {
      amountFen: 1600,
      transactionId: 'wx-tx-room-settled',
      paidAtMs: 1,
      callbackReceivedAtMs: Date.now(),
    });

    expect(res.status).toBe('paid');
    expect(tx.selfOrderPaymentAttempt.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'succeeded',
          transactionId: 'wx-tx-room-settled',
          failureReason: expect.stringContaining('退款'),
        }),
      }),
    );
    expect(settleSpy).not.toHaveBeenCalled();
  });
});
