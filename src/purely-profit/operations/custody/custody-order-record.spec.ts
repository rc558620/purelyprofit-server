// 建单落库与事务外 P2002 重试单测：杜绝 PG 中止事务内 25P02、空串幂等键冲突与非唯一错误盲重试
import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { CustodyOrder } from '@prisma/client';
import type { PrismaService } from '../../../prisma/prisma.service';
import {
  assertSameCustodyCreateRequest,
  createCustodyOrderWithRetry,
  normalizeCustodyIdempotencyKey,
} from './custody-order-record';
import type { CustodyCreateInput } from './custody.types';

const NOW = new Date('2026-12-27T08:00:00.000Z');

const makeP2002 = (target: string[]): Error => {
  const err = Object.create(
    Prisma.PrismaClientKnownRequestError.prototype,
  ) as Error & { code: string; meta: { target: string[] } };
  err.message = 'Unique constraint failed';
  err.code = 'P2002';
  err.meta = { target };
  return err;
};

const buildInput = (
  overrides: Partial<CustodyCreateInput> = {},
): CustodyCreateInput => ({
  storeId: 7,
  createdByStaffId: 88,
  createdByName: '店员',
  member: { memberId: 303, memberName: '王会员', memberPhone: '13800008000' },
  productId: null,
  productName: '自带茶叶',
  specName: null,
  unit: '罐',
  totalQty: 2,
  location: null,
  storedAt: NOW,
  expireAt: null,
  stockMode: 'sold',
  sourceOrderId: null,
  note: null,
  image: null,
  idempotencyKey: 'idem-create-1',
  ...overrides,
});

const buildOrder = (overrides: Partial<CustodyOrder> = {}): CustodyOrder =>
  ({
    id: 55,
    storeId: 7,
    orderNo: 'CS20261227000001',
    memberId: 303,
    memberNameSnapshot: '王会员',
    memberPhoneSnapshot: '13800008000',
    productId: null,
    productName: '自带茶叶',
    specName: null,
    unit: '罐',
    totalQty: 2,
    remainingQty: 2,
    stockMode: 'sold',
    location: null,
    storedAt: NOW,
    expireAt: null,
    status: 'draft',
    sourceOrderId: null,
    createdByStaffId: 88,
    createdByNameSnapshot: '店员',
    voidedByStaffId: null,
    voidedAt: null,
    voidReason: null,
    idempotencyKey: 'idem-create-1',
    image: null,
    note: null,
    deletedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  }) as CustodyOrder;

describe('normalizeCustodyIdempotencyKey', () => {
  it('空串与纯空格归一为 null（避开 PG IS NOT NULL 部分唯一索引），正常字符串去首尾空格', () => {
    expect(normalizeCustodyIdempotencyKey('')).toBeNull();
    expect(normalizeCustodyIdempotencyKey('   ')).toBeNull();
    expect(normalizeCustodyIdempotencyKey(undefined)).toBeNull();
    expect(normalizeCustodyIdempotencyKey('  abc-1 ')).toBe('abc-1');
  });
});

describe('createCustodyOrderWithRetry 事务外 P2002 处理', () => {
  it('order_no 撞号时在全新 $transaction 重试（不在中止事务内重查/重插），第二次成功落单', async () => {
    const createMock = jest
      .fn()
      .mockRejectedValueOnce(makeP2002(['order_no']))
      .mockResolvedValueOnce(buildOrder({ orderNo: 'CS20261227000002' }));
    const tx = { custodyOrder: { create: createMock } };
    const prisma = {
      $transaction: jest
        .fn()
        .mockImplementation((cb: (t: typeof tx) => Promise<unknown>) => cb(tx)),
      custodyOrder: { findFirst: jest.fn() },
    };

    const result = await createCustodyOrderWithRetry(
      prisma as unknown as PrismaService,
      buildInput(),
      true,
    );

    expect(result.replayed).toBe(false);
    expect(result.order.orderNo).toBe('CS20261227000002');
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    expect(prisma.custodyOrder.findFirst).not.toHaveBeenCalled();
  });

  it('idempotency_key 并发冲突：事务只跑一次，回滚后在外部连接回查幂等单并回放（不重复建单）', async () => {
    const createMock = jest
      .fn()
      .mockRejectedValue(makeP2002(['idempotency_key']));
    const tx = { custodyOrder: { create: createMock } };
    const existing = buildOrder();
    const findFirst = jest.fn().mockResolvedValue(existing);
    const prisma = {
      $transaction: jest
        .fn()
        .mockImplementation((cb: (t: typeof tx) => Promise<unknown>) => cb(tx)),
      custodyOrder: { findFirst },
    };

    const result = await createCustodyOrderWithRetry(
      prisma as unknown as PrismaService,
      buildInput(),
      true,
    );

    expect(result).toEqual({ order: existing, replayed: true });
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(createMock).toHaveBeenCalledTimes(1);
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { storeId: 7, idempotencyKey: 'idem-create-1', deletedAt: null },
      }),
    );
  });

  it('idempotency_key 撞号但已有单据参数与本次不一致时抛 ConflictException，绝不静默回放错单', async () => {
    const tx = {
      custodyOrder: {
        create: jest.fn().mockRejectedValue(makeP2002(['idempotency_key'])),
      },
    };
    const prisma = {
      $transaction: jest
        .fn()
        .mockImplementation((cb: (t: typeof tx) => Promise<unknown>) => cb(tx)),
      custodyOrder: {
        findFirst: jest.fn().mockResolvedValue(buildOrder({ totalQty: 99 })),
      },
    };

    await expect(
      createCustodyOrderWithRetry(
        prisma as unknown as PrismaService,
        buildInput(),
        true,
      ),
    ).rejects.toThrow(ConflictException);
  });

  it('非 P2002 系统错误或无关唯一字段 P2002 不做盲目重试，原样抛错', async () => {
    const tx1 = {
      custodyOrder: {
        create: jest.fn().mockRejectedValue(new Error('connection reset')),
      },
    };
    const tx2 = {
      custodyOrder: {
        create: jest.fn().mockRejectedValue(makeP2002(['member_id'])),
      },
    };
    const prisma = {
      $transaction: jest
        .fn()
        .mockImplementationOnce((cb: (t: typeof tx1) => Promise<unknown>) =>
          cb(tx1),
        )
        .mockImplementationOnce((cb: (t: typeof tx2) => Promise<unknown>) =>
          cb(tx2),
        ),
      custodyOrder: { findFirst: jest.fn() },
    };

    await expect(
      createCustodyOrderWithRetry(
        prisma as unknown as PrismaService,
        buildInput(),
        true,
      ),
    ).rejects.toThrow('connection reset');
    await expect(
      createCustodyOrderWithRetry(
        prisma as unknown as PrismaService,
        buildInput(),
        true,
      ),
    ).rejects.toHaveProperty('code', 'P2002');
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
  });

  it('单号连续 5 次撞号后放弃并抛 ConflictException', async () => {
    const tx = {
      custodyOrder: {
        create: jest.fn().mockRejectedValue(makeP2002(['order_no'])),
      },
    };
    const prisma = {
      $transaction: jest
        .fn()
        .mockImplementation((cb: (t: typeof tx) => Promise<unknown>) => cb(tx)),
      custodyOrder: { findFirst: jest.fn() },
    };

    await expect(
      createCustodyOrderWithRetry(
        prisma as unknown as PrismaService,
        buildInput(),
        true,
      ),
    ).rejects.toThrow(ConflictException);
    expect(prisma.$transaction).toHaveBeenCalledTimes(5);
  });
});

describe('assertSameCustodyCreateRequest', () => {
  it('会员、商品、数量、库存口径一致时通过；任一关键字段不同则拒绝', () => {
    const input = buildInput();
    expect(() =>
      assertSameCustodyCreateRequest(buildOrder(), input),
    ).not.toThrow();
    expect(() =>
      assertSameCustodyCreateRequest(
        buildOrder({ stockMode: 'frozen' }),
        input,
      ),
    ).toThrow(ConflictException);
  });
});
