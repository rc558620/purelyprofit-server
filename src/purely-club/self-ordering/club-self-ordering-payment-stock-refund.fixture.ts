// 支付库存失败回归测试桩：带事务快照回滚语义的内存库（事务抛错丢弃草稿，独立事务只提交草稿内字段）
import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '../../prisma/prisma.service';
import { SpaceSessionLivePreviewPublisherService } from '../../purely-profit/operations/spaces/space-session-live-preview-publisher.service';
import { ClubPaymentLockService } from '../payments/club-payment-lock.service';
import { ClubPaymentModeService } from '../payments/club-payment-mode.service';
import { ClubWechatJsapiService } from '../payments/club-wechat-jsapi.service';
import { ClubWechatOpenidService } from '../payments/club-wechat-openid.service';
import { ClubScanOrderingMarketingCustomerService } from '../scan-ordering/club-scan-ordering-marketing-customer.service';
import { ClubSelfOrderingPaymentNotifierService } from './club-self-ordering-payment-notifier.service';
import { ClubSelfOrderingPaymentRepository } from './club-self-ordering-payment.repository';
import { ClubSelfOrderingPaymentSettlementService } from './club-self-ordering-payment-settlement.service';
import { ClubSelfOrderingPaymentService } from './club-self-ordering-payment.service';
import { ClubSelfOrderingSessionBridgeService } from './club-self-ordering-session-bridge.service';

export const STOCK_REFUND_MERCHANT_NO = 'SF100-ABCD';
export const STOCK_REFUND_CALLBACK_PARAMS = {
  amountFen: 1600,
  transactionId: 'wx-tx-stock-001',
  paidAtMs: 1,
  callbackReceivedAtMs: Date.now(),
};

interface MockOrderState {
  id: number;
  orderNo: string;
  storeId: number;
  sessionId: number;
  spaceId: number;
  clubUserId: number;
  remark: string | null;
  itemTotalAmount: number;
  payableAmount: number;
  paidAmount: number;
  paymentStatus: string;
  version: number;
  paidAt: Date | null;
  createdAt: Date;
  items: Array<{
    id: number;
    productId: string;
    productName: string;
    categoryName: string | null;
    salePrice: number;
    costPrice: number;
    quantity: number;
    specSignature: string | null;
    specs: Array<{ specOptionNameSnapshot: string }>;
  }>;
}

interface MockAttemptState {
  id: number;
  orderId: number;
  amountFen: number;
  status: string;
  transactionId: string | null;
  failureReason: string | null;
}

interface MockDbState {
  order: MockOrderState;
  attempt: MockAttemptState;
  sessionItems: Array<Record<string, unknown>>;
}

interface OrderUpdateArgs {
  data: {
    paymentStatus: string;
    paidAmount: number;
    paidAt: Date;
    version: { increment: number };
  };
}

const buildTxClient = (draft: MockDbState): Record<string, unknown> => ({
  $queryRaw: jest
    .fn()
    .mockResolvedValue([{ id: 42, storeId: 1, status: 'active' }]),
  selfOrder: {
    findFirst: jest
      .fn()
      .mockImplementation(() => Promise.resolve({ ...draft.order })),
    updateMany: jest.fn().mockImplementation((args: OrderUpdateArgs) => {
      draft.order.paymentStatus = args.data.paymentStatus;
      draft.order.paidAmount = args.data.paidAmount;
      draft.order.paidAt = args.data.paidAt;
      draft.order.version += args.data.version.increment;
      return Promise.resolve({ count: 1 });
    }),
  },
  selfOrderPaymentAttempt: {
    findUnique: jest
      .fn()
      .mockImplementation(() => Promise.resolve({ ...draft.attempt })),
    update: jest
      .fn()
      .mockImplementation((args: { data: Partial<MockAttemptState> }) => {
        Object.assign(draft.attempt, args.data);
        return Promise.resolve({ ...draft.attempt });
      }),
    upsert: jest
      .fn()
      .mockImplementation((args: { update: Partial<MockAttemptState> }) => {
        Object.assign(draft.attempt, args.update);
        return Promise.resolve({ ...draft.attempt });
      }),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
  },
  selfOrderBalanceTransaction: { upsert: jest.fn().mockResolvedValue({}) },
  spaceSessionItem: {
    findFirst: jest.fn().mockResolvedValue(null),
    aggregate: jest.fn().mockResolvedValue({ _max: { sortOrder: null } }),
    createMany: jest
      .fn()
      .mockImplementation((args: { data: Array<Record<string, unknown>> }) => {
        draft.sessionItems.push(...args.data);
        return Promise.resolve({ count: args.data.length });
      }),
  },
  spaceSession: { update: jest.fn().mockResolvedValue({}) },
});

/** 构造支付服务 + 真实仓储/落账/桥接协作者 + 内存事务桩 */
export const buildStockRefundHarness = async (): Promise<{
  db: MockDbState;
  prisma: {
    $transaction: jest.Mock;
  };
  notifier: { broadcastOrderPaid: jest.Mock };
  livePreview: { publishForSession: jest.Mock };
  service: ClubSelfOrderingPaymentService;
  rawPrisma: Record<string, unknown>;
}> => {
  const db: MockDbState = {
    order: {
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
    },
    attempt: {
      id: 9,
      orderId: 1,
      amountFen: 1600,
      status: 'created',
      transactionId: null,
      failureReason: null,
    },
    sessionItems: [],
  };

  const $transaction = jest.fn(
    async (cb: (client: unknown) => Promise<unknown>): Promise<unknown> => {
      const draft = structuredClone(db);
      const result = await cb(buildTxClient(draft));
      db.order = draft.order;
      db.attempt = draft.attempt;
      db.sessionItems = draft.sessionItems;
      return result;
    },
  );

  const rawPrisma: Record<string, unknown> = {
    selfOrder: {
      findFirst: jest
        .fn()
        .mockImplementation((args: { where?: { paymentStatus?: string } }) => {
          const expected = args.where?.paymentStatus;
          if (expected && db.order.paymentStatus !== expected) {
            return Promise.resolve(null);
          }
          return Promise.resolve({ ...db.order });
        }),
      findMany: jest
        .fn()
        .mockImplementation(() =>
          Promise.resolve(
            db.order.paymentStatus === 'unpaid'
              ? [{ id: db.order.id, clubUserId: db.order.clubUserId }]
              : [],
          ),
        ),
      findUnique: jest
        .fn()
        .mockImplementation(() =>
          Promise.resolve({ orderNo: db.order.orderNo }),
        ),
    },
    selfOrderPaymentAttempt: {
      findUnique: jest
        .fn()
        .mockImplementation((args: { where: { merchantPaymentNo: string } }) =>
          Promise.resolve(
            args.where.merchantPaymentNo === STOCK_REFUND_MERCHANT_NO
              ? {
                  id: db.attempt.id,
                  orderId: db.attempt.orderId,
                  amountFen: db.attempt.amountFen,
                  status: db.attempt.status,
                }
              : null,
          ),
        ),
      findMany: jest
        .fn()
        .mockImplementation(() =>
          Promise.resolve([
            { merchantPaymentNo: STOCK_REFUND_MERCHANT_NO, amountFen: 1600 },
          ]),
        ),
    },
    $transaction,
  };

  const notifier = {
    broadcastOrderPaid: jest.fn().mockResolvedValue(undefined),
  };
  const livePreview = {
    publishForSession: jest.fn().mockResolvedValue(undefined),
  };

  const moduleRef: TestingModule = await Test.createTestingModule({
    providers: [
      ClubSelfOrderingPaymentService,
      ClubSelfOrderingSessionBridgeService,
      ClubSelfOrderingPaymentRepository,
      ClubSelfOrderingPaymentSettlementService,
      { provide: PrismaService, useValue: rawPrisma },
      { provide: ClubPaymentModeService, useValue: {} },
      {
        provide: ClubPaymentLockService,
        useValue: {
          withOrderLock: jest.fn(
            (_key: string, cb: () => Promise<unknown>): Promise<unknown> =>
              cb(),
          ),
        },
      },
      { provide: ClubWechatJsapiService, useValue: {} },
      { provide: ClubWechatOpenidService, useValue: {} },
      {
        provide: ClubScanOrderingMarketingCustomerService,
        useValue: {
          resolveActiveCustomer: jest.fn().mockResolvedValue({ id: 55 }),
        },
      },
      { provide: ClubSelfOrderingPaymentNotifierService, useValue: notifier },
      {
        provide: SpaceSessionLivePreviewPublisherService,
        useValue: livePreview,
      },
    ],
  }).compile();

  return {
    db,
    prisma: { $transaction },
    notifier,
    livePreview,
    service: moduleRef.get(ClubSelfOrderingPaymentService),
    rawPrisma,
  };
};
