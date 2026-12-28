// 手动调次占用守卫与状态校正回归测试（#4）
import { ConflictException } from '@nestjs/common';
import type { MemberCard, Prisma } from '@prisma/client';
import { applyTimesAdjustment } from './member-card-adjust.writer';

const FUTURE_EXPIRES_AT = new Date('2099-01-01T00:00:00.000Z');
const PAST_EXPIRES_AT = new Date('2020-01-01T00:00:00.000Z');

const buildCard = (overrides: Record<string, unknown> = {}) =>
  ({
    id: 36,
    storeId: 18,
    kind: 'times',
    status: 'active',
    remainTimes: 2,
    totalTimes: 10,
    ...overrides,
  }) as unknown as MemberCard;

const createTx = (options?: {
  current?: {
    remainTimes: number | null;
    status: MemberCard['status'];
    expiresAt?: Date | null;
  } | null;
  after?: {
    remainTimes: number | null;
    totalTimes: number | null;
    status: MemberCard['status'];
  };
  activeSession?: { id: number } | null;
  pendingReserve?: { id: number } | null;
}) => {
  const current =
    options && 'current' in options
      ? options.current
      : { remainTimes: 2, status: 'active' };
  const memberCard = {
    findUnique: jest
      .fn()
      .mockResolvedValue(
        current ? { expiresAt: FUTURE_EXPIRES_AT, ...current } : null,
      ),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    findUniqueOrThrow: jest.fn().mockResolvedValue(
      options?.after ?? {
        remainTimes: 0,
        totalTimes: 8,
        status: 'active',
      },
    ),
    update: jest.fn().mockResolvedValue({}),
  };
  const spaceSession = {
    findFirst: jest.fn().mockResolvedValue(options?.activeSession ?? null),
  };
  const memberCardTransaction = {
    findFirst: jest.fn().mockResolvedValue(options?.pendingReserve ?? null),
    create: jest.fn().mockResolvedValue({ id: 501 }),
  };
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue([{ id: 36 }]),
    memberCard,
    spaceSession,
    memberCardTransaction,
  };
  return {
    tx: tx as unknown as Prisma.TransactionClient,
    memberCard,
    spaceSession,
    memberCardTransaction,
  };
};

const buildContext = (
  overrides: Partial<Parameters<typeof applyTimesAdjustment>[1]> = {},
) => ({
  card: buildCard(),
  delta: -2,
  remark: '调整次数',
  operatorStaffId: 9,
  operatorName: '店员',
  requestId: 'req-1',
  ...overrides,
});

describe('applyTimesAdjustment - 预扣/场次占用保护', () => {
  it('有未释放预扣时扣减到 0 抛 409，不写次数和状态', async () => {
    const { tx, memberCard, memberCardTransaction } = createTx({
      current: { remainTimes: 2, status: 'active' },
      pendingReserve: { id: 501 },
    });

    await expect(
      applyTimesAdjustment(tx, buildContext({ delta: -2 })),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(memberCard.updateMany).not.toHaveBeenCalled();
    expect(memberCard.update).not.toHaveBeenCalled();
    expect(memberCardTransaction.create).not.toHaveBeenCalled();
  });

  it('有活动场次时扣减到 0 抛 409，不再查询流水扣减', async () => {
    const { tx, memberCard, memberCardTransaction, spaceSession } = createTx({
      current: { remainTimes: 1, status: 'active' },
      activeSession: { id: 77 },
    });

    await expect(
      applyTimesAdjustment(tx, buildContext({ delta: -1 })),
    ).rejects.toThrow('未结账的空间场次');
    expect(spaceSession.findFirst).toHaveBeenCalledWith({
      where: { activeCardId: 36, status: 'active' },
      select: { id: true },
    });
    expect(memberCardTransaction.findFirst).not.toHaveBeenCalled();
    expect(memberCard.updateMany).not.toHaveBeenCalled();
  });

  it('扣减后仍保留余次时允许有预扣的卡调次', async () => {
    const { tx, memberCard } = createTx({
      current: { remainTimes: 5, status: 'active' },
      after: { remainTimes: 3, totalTimes: 8, status: 'active' },
      pendingReserve: { id: 501 },
    });

    const result = await applyTimesAdjustment(tx, buildContext({ delta: -2 }));

    expect(result).toBe(3);
    expect(memberCard.updateMany).toHaveBeenCalledTimes(1);
    expect(memberCard.update).not.toHaveBeenCalled();
  });

  it('无占用时扣到 0 正常写 exhausted', async () => {
    const { tx, memberCard, memberCardTransaction } = createTx({
      current: { remainTimes: 2, status: 'active' },
      after: { remainTimes: 0, totalTimes: 8, status: 'active' },
    });

    const result = await applyTimesAdjustment(tx, buildContext({ delta: -2 }));

    expect(result).toBe(0);
    expect(memberCard.update).toHaveBeenCalledWith({
      where: { id: 36 },
      data: { status: 'exhausted' },
    });
    expect(memberCardTransaction.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ deltaTimes: -2, afterTimes: 0 }),
      }),
    );
  });

  it('exhausted 卡正向加次恢复 active，且更新白名单不含 frozen/voided', async () => {
    const { tx, memberCard } = createTx({
      current: { remainTimes: 0, status: 'exhausted' },
      after: { remainTimes: 3, totalTimes: 13, status: 'exhausted' },
    });

    const result = await applyTimesAdjustment(tx, buildContext({ delta: 3 }));

    expect(result).toBe(3);
    expect(memberCard.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: { in: ['active', 'exhausted'] },
        }),
      }),
    );
    expect(memberCard.update).toHaveBeenCalledWith({
      where: { id: 36 },
      data: { status: 'active' },
    });
  });

  it('先锁卡行再改次数，且非可调状态直接拒绝', async () => {
    const { tx, memberCard } = createTx({
      current: {
        remainTimes: 5,
        status: 'frozen',
        expiresAt: FUTURE_EXPIRES_AT,
      },
    });

    await expect(
      applyTimesAdjustment(tx, buildContext()),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    expect(memberCard.updateMany).not.toHaveBeenCalled();
  });
});

describe('applyTimesAdjustment - 过期次数卡调次守卫', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([-1, 1])(
    '锁后重读发现已过期（delta=%i）抛 409，不写 updateMany、状态或流水',
    async (delta) => {
      const { tx, memberCard, memberCardTransaction, spaceSession } = createTx({
        current: {
          remainTimes: 5,
          status: 'active',
          expiresAt: PAST_EXPIRES_AT,
        },
      });

      await expect(
        applyTimesAdjustment(tx, buildContext({ delta })),
      ).rejects.toBeInstanceOf(ConflictException);
      await expect(
        applyTimesAdjustment(tx, buildContext({ delta })),
      ).rejects.toThrow('会员卡已过期，无法调整次数');

      expect(memberCard.updateMany).not.toHaveBeenCalled();
      expect(memberCard.update).not.toHaveBeenCalled();
      expect(memberCardTransaction.create).not.toHaveBeenCalled();
      expect(spaceSession.findFirst).not.toHaveBeenCalled();
    },
  );

  it('expiresAt 恰好等于当前时刻（<= now）同样按已过期拒绝', async () => {
    const nowMs = 1_800_000_000_000;
    jest.spyOn(Date, 'now').mockReturnValue(nowMs);
    const { tx, memberCard } = createTx({
      current: {
        remainTimes: 5,
        status: 'active',
        expiresAt: new Date(nowMs),
      },
    });

    await expect(
      applyTimesAdjustment(tx, buildContext({ delta: 1 })),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(memberCard.updateMany).not.toHaveBeenCalled();
  });

  it('expiresAt 为 null（不设到期）时正常调次', async () => {
    const { tx, memberCard } = createTx({
      current: { remainTimes: 2, status: 'active', expiresAt: null },
      after: { remainTimes: 3, totalTimes: 11, status: 'active' },
    });

    const result = await applyTimesAdjustment(tx, buildContext({ delta: 1 }));

    expect(result).toBe(3);
    expect(memberCard.updateMany).toHaveBeenCalledTimes(1);
  });
});
