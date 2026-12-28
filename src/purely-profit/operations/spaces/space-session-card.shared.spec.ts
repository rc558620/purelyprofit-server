import type { Prisma } from '@prisma/client';
import {
  assertMemberCardUsable,
  releaseMemberCardReservation,
  reserveMemberCardTimes,
  type UsableMemberCardSnapshot,
} from './space-session-card.shared';

/** 次数卡持卡快照（默认 10 次里剩 5 次，单次扣 1 次） */
const buildTimesCard = (overrides: Record<string, unknown> = {}) => ({
  id: 36,
  storeId: 18,
  customerId: 128,
  cardNo: 'MC20260101',
  kind: 'times',
  status: 'active',
  startsAt: new Date('2026-01-01T00:00:00.000Z'),
  expiresAt: new Date('2027-01-01T00:00:00.000Z'),
  remainTimes: 5,
  plan: {
    perUseTimes: 1,
    usableSpaceTypes: [],
    usableWeekdays: [],
    maxGuestPerUse: null,
  },
  ...overrides,
});

describe('space-session-card.shared', () => {
  const mocks = {
    $queryRaw: jest.fn(),
    memberCard: {
      findFirst: jest.fn(),
      updateMany: jest.fn(),
      updateManyAndReturn: jest.fn(),
    },
    memberCardTransaction: {
      create: jest.fn(),
      findMany: jest.fn(),
      updateMany: jest.fn(),
      updateManyAndReturn: jest.fn(),
      createMany: jest.fn(),
    },
  };

  const tx = mocks as unknown as Prisma.TransactionClient;

  const baseParams = {
    storeId: 18,
    customerId: 128,
    cardId: 36,
    spaceTypeId: 3,
    spaceTypeName: '台球桌',
    guestCount: 2,
    now: new Date('2026-06-07T10:00:00.000Z'),
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mocks.memberCardTransaction.create.mockResolvedValue({ id: 501 });
    mocks.memberCardTransaction.findMany.mockResolvedValue([{ cardId: 36 }]);
    mocks.$queryRaw.mockResolvedValue([{ id: 36 }]);
  });

  describe('assertMemberCardUsable', () => {
    it('次数卡校验通过时返回模板配置的单次扣减次数', async () => {
      mocks.memberCard.findFirst.mockResolvedValue(buildTimesCard());

      const snapshot = await assertMemberCardUsable(tx, {
        ...baseParams,
        // 2026-06-07 是周日（ISO 7）
      });

      expect(snapshot).toEqual({
        cardId: 36,
        cardNo: 'MC20260101',
        kind: 'times',
        perUseTimes: 1,
      });
    });

    it('时长卡不扣次（perUseTimes 为 0）', async () => {
      mocks.memberCard.findFirst.mockResolvedValue(
        buildTimesCard({ kind: 'monthly', remainTimes: null }),
      );

      const snapshot = await assertMemberCardUsable(tx, baseParams);

      expect(snapshot.perUseTimes).toBe(0);
    });

    it('卡不属于当前顾客时拒绝开台', async () => {
      mocks.memberCard.findFirst.mockResolvedValue(
        buildTimesCard({ customerId: 999 }),
      );

      await expect(assertMemberCardUsable(tx, baseParams)).rejects.toThrow(
        '该会员卡不属于当前顾客，请重新识别会员',
      );
    });

    it('跨门店的卡按「不存在」处理，避免越权探测', async () => {
      mocks.memberCard.findFirst.mockResolvedValue(
        buildTimesCard({ storeId: 20 }),
      );

      await expect(assertMemberCardUsable(tx, baseParams)).rejects.toThrow(
        '会员卡不存在',
      );
    });

    it('卡已过期（状态或有效期到期）时拒绝开台', async () => {
      mocks.memberCard.findFirst.mockResolvedValue(
        buildTimesCard({ status: 'expired' }),
      );

      await expect(assertMemberCardUsable(tx, baseParams)).rejects.toThrow(
        '该会员卡已过期',
      );
    });

    it('剩余次数不足时在只读阶段就拒绝', async () => {
      mocks.memberCard.findFirst.mockResolvedValue(
        buildTimesCard({
          remainTimes: 0,
          plan: {
            perUseTimes: 1,
            usableSpaceTypes: [],
            usableWeekdays: [],
            maxGuestPerUse: null,
          },
        }),
      );

      await expect(assertMemberCardUsable(tx, baseParams)).rejects.toThrow(
        '该会员卡剩余次数不足',
      );
    });

    it('模板限定了不可用的空间类型时拒绝开台', async () => {
      mocks.memberCard.findFirst.mockResolvedValue(
        buildTimesCard({
          plan: {
            perUseTimes: 1,
            usableSpaceTypes: ['棋牌室'],
            usableWeekdays: [],
            maxGuestPerUse: null,
          },
        }),
      );

      await expect(assertMemberCardUsable(tx, baseParams)).rejects.toThrow(
        '该会员卡不适用于当前空间类型',
      );
    });

    it('usableSpaceTypes 兼容按空间类型名称配置（大小写不敏感）', async () => {
      mocks.memberCard.findFirst.mockResolvedValue(
        buildTimesCard({
          plan: {
            perUseTimes: 1,
            usableSpaceTypes: ['台球桌'],
            usableWeekdays: [],
            maxGuestPerUse: null,
          },
        }),
      );

      await expect(
        assertMemberCardUsable(tx, baseParams),
      ).resolves.toMatchObject({ cardId: 36 });
    });

    it('模板限定了不可用的星期时拒绝开台', async () => {
      mocks.memberCard.findFirst.mockResolvedValue(
        buildTimesCard({
          plan: {
            perUseTimes: 1,
            usableSpaceTypes: [],
            usableWeekdays: [1],
            maxGuestPerUse: null,
          },
        }),
      );

      // 2026-06-07 为周日（ISO 7），模板只允许周一
      await expect(assertMemberCardUsable(tx, baseParams)).rejects.toThrow(
        '该会员卡今日不可用',
      );
    });

    it('星期限制按上海时区：UTC 周日 16:30（北京周一 00:30）配星期一可用通过', async () => {
      // 2026-06-07T16:30:00Z 在上海时区为 2026-06-08（周一）00:30，
      // 若误用 UTC/进程本地 getDay() 会算成周日而拒绝
      mocks.memberCard.findFirst.mockResolvedValue(
        buildTimesCard({
          plan: {
            perUseTimes: 1,
            usableSpaceTypes: [],
            usableWeekdays: [1],
            maxGuestPerUse: null,
          },
        }),
      );

      await expect(
        assertMemberCardUsable(tx, {
          ...baseParams,
          now: new Date('2026-06-07T16:30:00.000Z'),
        }),
      ).resolves.toMatchObject({ cardId: 36 });
    });

    it('星期限制按上海时区：UTC 周日 16:30（北京周一 00:30）配星期日拒绝', async () => {
      mocks.memberCard.findFirst.mockResolvedValue(
        buildTimesCard({
          plan: {
            perUseTimes: 1,
            usableSpaceTypes: [],
            usableWeekdays: [7],
            maxGuestPerUse: null,
          },
        }),
      );

      await expect(
        assertMemberCardUsable(tx, {
          ...baseParams,
          now: new Date('2026-06-07T16:30:00.000Z'),
        }),
      ).rejects.toThrow('该会员卡今日不可用');
    });

    it.each([
      { utc: '2026-06-07T15:59:59.000Z', label: '北京周日 23:59:59', iso: 7 },
      { utc: '2026-06-07T16:00:00.000Z', label: '北京周一 00:00:00', iso: 1 },
      { utc: '2026-06-07T23:59:59.000Z', label: '北京周一 07:59:59', iso: 1 },
      { utc: '2026-06-13T16:00:00.000Z', label: '北京周日 00:00:00', iso: 7 },
    ])(
      '上海星期边界（$label）映射 ISO 星期 $iso，不依赖进程本地时区',
      async ({ utc, iso }) => {
        const buildPlanWithWeekdays = (usableWeekdays: number[]) => ({
          perUseTimes: 1,
          usableSpaceTypes: [],
          usableWeekdays,
          maxGuestPerUse: null,
        });

        mocks.memberCard.findFirst.mockResolvedValue(
          buildTimesCard({ plan: buildPlanWithWeekdays([iso]) }),
        );
        await expect(
          assertMemberCardUsable(tx, { ...baseParams, now: new Date(utc) }),
        ).resolves.toMatchObject({ cardId: 36 });

        const otherIso = iso === 7 ? 1 : 7;
        mocks.memberCard.findFirst.mockResolvedValue(
          buildTimesCard({ plan: buildPlanWithWeekdays([otherIso]) }),
        );
        await expect(
          assertMemberCardUsable(tx, { ...baseParams, now: new Date(utc) }),
        ).rejects.toThrow('该会员卡今日不可用');
      },
    );

    it('开台人数超过模板上限时拒绝开台', async () => {
      mocks.memberCard.findFirst.mockResolvedValue(
        buildTimesCard({
          plan: {
            perUseTimes: 1,
            usableSpaceTypes: [],
            usableWeekdays: [],
            maxGuestPerUse: 1,
          },
        }),
      );

      await expect(assertMemberCardUsable(tx, baseParams)).rejects.toThrow(
        '该会员卡单次最多 1 人使用',
      );
    });

    it('作废卡拒绝开台，并给出明确的「已作废」原因而非兜底文案', async () => {
      mocks.memberCard.findFirst.mockResolvedValue(
        buildTimesCard({ status: 'voided' }),
      );

      await expect(assertMemberCardUsable(tx, baseParams)).rejects.toThrow(
        '该会员卡已作废，无法使用',
      );
    });

    it('作废的时长卡同样拒绝开台（不因不扣次而放行）', async () => {
      mocks.memberCard.findFirst.mockResolvedValue(
        buildTimesCard({
          kind: 'monthly',
          remainTimes: null,
          status: 'voided',
        }),
      );

      await expect(assertMemberCardUsable(tx, baseParams)).rejects.toThrow(
        '该会员卡已作废，无法使用',
      );
    });
  });

  describe('reserveMemberCardTimes', () => {
    const snapshot: UsableMemberCardSnapshot = {
      cardId: 36,
      cardNo: 'MC20260101',
      kind: 'times',
      perUseTimes: 2,
    };

    it('按条件原子扣减并写 pending reserve 流水', async () => {
      mocks.memberCard.updateManyAndReturn.mockResolvedValue([
        { remainTimes: 3 },
      ]);

      const result = await reserveMemberCardTimes(tx, {
        snapshot,
        sessionId: 9,
        storeId: 18,
        spaceNameSnapshot: 'A01',
        operatorStaffId: 8,
        operatorNameSnapshot: '老板',
      });

      expect(mocks.memberCard.updateManyAndReturn).toHaveBeenCalledWith({
        where: {
          id: 36,
          storeId: 18,
          status: 'active',
          remainTimes: { gte: 2 },
        },
        data: { remainTimes: { decrement: 2 } },
        select: { remainTimes: true },
      });
      // 流水按「更新后的值」反推变更前值，避免预读快照在并发下漂移
      expect(mocks.memberCardTransaction.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            changeType: 'reserve',
            status: 'pending',
            deltaTimes: -2,
            beforeTimes: 5,
            afterTimes: 3,
            relatedSessionId: 9,
            relatedSpaceNameSnapshot: 'A01',
            operatorType: 'cashier',
          }),
        }),
      );
      expect(result).toMatchObject({
        reserved: true,
        perUseTimes: 2,
        beforeTimes: 5,
        afterTimes: 3,
        transactionId: 501,
      });
    });

    it('条件更新命中 0 行（并发抢占 / 次数不足）时抛冲突且不写流水', async () => {
      mocks.memberCard.updateManyAndReturn.mockResolvedValue([]);

      await expect(
        reserveMemberCardTimes(tx, {
          snapshot,
          sessionId: 9,
          storeId: 18,
          spaceNameSnapshot: 'A01',
        }),
      ).rejects.toThrow('该会员卡剩余次数不足');

      expect(mocks.memberCardTransaction.create).not.toHaveBeenCalled();
    });

    it('时长卡不扣次也不写流水', async () => {
      const result = await reserveMemberCardTimes(tx, {
        snapshot: { ...snapshot, kind: 'monthly', perUseTimes: 0 },
        sessionId: 9,
        storeId: 18,
        spaceNameSnapshot: 'A01',
      });

      expect(result.reserved).toBe(false);
      expect(mocks.memberCard.updateManyAndReturn).not.toHaveBeenCalled();
      expect(mocks.memberCardTransaction.create).not.toHaveBeenCalled();
    });
  });

  describe('releaseMemberCardReservation', () => {
    const reservationRow = (overrides: Record<string, unknown> = {}) => ({
      id: 501,
      storeId: 18,
      cardId: 36,
      deltaTimes: -2,
      relatedSpaceNameSnapshot: 'A01',
      ...overrides,
    });

    it('把 pending 预扣置 cancelled 并回加次数、追加 release 流水', async () => {
      mocks.memberCardTransaction.updateManyAndReturn.mockResolvedValue([
        reservationRow(),
      ]);
      mocks.memberCard.updateManyAndReturn.mockResolvedValue([
        { remainTimes: 5 },
      ]);

      const result = await releaseMemberCardReservation(tx, { sessionId: 9 });

      // 1 条 UPDATE ... RETURNING 同时完成「幂等抢占」与「取回被释放的行」
      expect(
        mocks.memberCardTransaction.updateManyAndReturn,
      ).toHaveBeenCalledWith({
        where: {
          relatedSessionId: 9,
          changeType: 'reserve',
          status: 'pending',
        },
        data: { status: 'cancelled', remark: '开台取消释放预扣' },
        select: {
          id: true,
          storeId: true,
          cardId: true,
          deltaTimes: true,
          relatedSpaceNameSnapshot: true,
        },
      });
      expect(mocks.memberCard.updateManyAndReturn).toHaveBeenCalledWith({
        where: { id: 36 },
        data: { remainTimes: { increment: 2 } },
        select: { remainTimes: true, status: true },
      });
      expect(mocks.memberCardTransaction.createMany).toHaveBeenCalledWith({
        data: [
          expect.objectContaining({
            changeType: 'release',
            status: 'done',
            deltaTimes: 2,
            beforeTimes: 3,
            afterTimes: 5,
            relatedSessionId: 9,
          }),
        ],
      });
      expect(result).toEqual({ releasedTransactions: 1, restoredTimes: 2 });
    });

    it('同一张卡多条预扣同时释放：只回加一次，流水前后值逐条递增', async () => {
      mocks.memberCardTransaction.updateManyAndReturn.mockResolvedValue([
        reservationRow({ id: 501, deltaTimes: -1 }),
        reservationRow({ id: 502, deltaTimes: -2 }),
        reservationRow({ id: 503, deltaTimes: -1 }),
      ]);
      // 回加 4 次后的最终余次
      mocks.memberCard.updateManyAndReturn.mockResolvedValue([
        { remainTimes: 10 },
      ]);

      const result = await releaseMemberCardReservation(tx, { sessionId: 9 });

      // 同一张卡只发一次 increment
      expect(mocks.memberCard.updateManyAndReturn).toHaveBeenCalledTimes(1);
      expect(mocks.memberCard.updateManyAndReturn).toHaveBeenCalledWith({
        where: { id: 36 },
        data: { remainTimes: { increment: 4 } },
        select: { remainTimes: true, status: true },
      });

      const rows = mocks.memberCardTransaction.createMany.mock.calls[0][0]
        .data as Array<{
        deltaTimes: number;
        beforeTimes: number | null;
        afterTimes: number | null;
      }>;
      // 插入顺序与预扣顺序一致，前后值逐条衔接
      expect(rows.map((row) => row.deltaTimes)).toEqual([1, 2, 1]);
      expect(rows.map((row) => row.afterTimes)).toEqual([7, 9, 10]);
      expect(rows.map((row) => row.beforeTimes)).toEqual([6, 7, 9]);
      expect(result).toEqual({ releasedTransactions: 3, restoredTimes: 4 });
    });

    it('多张卡同时释放：每张卡各回加一次，互不串值', async () => {
      mocks.memberCardTransaction.updateManyAndReturn.mockResolvedValue([
        reservationRow({ id: 501, cardId: 36, deltaTimes: -2 }),
        reservationRow({ id: 502, cardId: 37, deltaTimes: -1 }),
        reservationRow({ id: 503, cardId: 36, deltaTimes: -3 }),
      ]);
      mocks.memberCard.updateManyAndReturn.mockImplementation(
        ({ where }: { where: { id: number } }) =>
          Promise.resolve([{ remainTimes: where.id === 36 ? 6 : 8 }]),
      );

      const result = await releaseMemberCardReservation(tx, { sessionId: 9 });

      expect(mocks.memberCard.updateManyAndReturn).toHaveBeenCalledTimes(2);

      const rows = mocks.memberCardTransaction.createMany.mock.calls[0][0]
        .data as Array<{
        cardId: number;
        beforeTimes: number | null;
        afterTimes: number | null;
      }>;
      expect(rows.map((row) => row.cardId)).toEqual([36, 37, 36]);
      // 卡 36：-2 落在 1→3，-3 落在 3→6；卡 37：-1 落在 7→8
      expect(rows.map((row) => row.afterTimes)).toEqual([3, 8, 6]);
      expect(rows.map((row) => row.beforeTimes)).toEqual([1, 7, 3]);
      expect(result).toEqual({ releasedTransactions: 3, restoredTimes: 6 });
    });

    it('部分预扣已被结账确认（RETURNING 只回本次抢到的行）时只释放剩余部分', async () => {
      // 两条 pending，其中一条已被结账确认 → 只有 1 条被本次置为 cancelled
      mocks.memberCardTransaction.updateManyAndReturn.mockResolvedValue([
        reservationRow({ id: 503, deltaTimes: -1 }),
      ]);
      mocks.memberCard.updateManyAndReturn.mockResolvedValue([
        { remainTimes: 4 },
      ]);

      const result = await releaseMemberCardReservation(tx, { sessionId: 9 });

      expect(mocks.memberCard.updateManyAndReturn).toHaveBeenCalledWith({
        where: { id: 36 },
        data: { remainTimes: { increment: 1 } },
        select: { remainTimes: true, status: true },
      });
      expect(result).toEqual({ releasedTransactions: 1, restoredTimes: 1 });
    });

    it('并发重复释放：RETURNING 为空集时幂等短路，不回加也不写流水', async () => {
      mocks.memberCardTransaction.updateManyAndReturn.mockResolvedValue([]);

      const result = await releaseMemberCardReservation(tx, { sessionId: 9 });

      expect(mocks.memberCard.updateManyAndReturn).not.toHaveBeenCalled();
      expect(mocks.memberCardTransaction.createMany).not.toHaveBeenCalled();
      expect(result).toEqual({ releasedTransactions: 0, restoredTimes: 0 });
    });

    it('deltaTimes 为 0 的预扣只置 cancelled，不回加也不写流水', async () => {
      mocks.memberCardTransaction.updateManyAndReturn.mockResolvedValue([
        reservationRow({ deltaTimes: 0 }),
      ]);

      const result = await releaseMemberCardReservation(tx, { sessionId: 9 });

      expect(mocks.memberCard.updateManyAndReturn).not.toHaveBeenCalled();
      expect(mocks.memberCardTransaction.createMany).not.toHaveBeenCalled();
      expect(result).toEqual({ releasedTransactions: 1, restoredTimes: 0 });
    });

    it('卡处于 exhausted 且释放后余次 > 0 时恢复为 active', async () => {
      mocks.memberCardTransaction.updateManyAndReturn.mockResolvedValue([
        reservationRow({ deltaTimes: -2 }),
      ]);
      mocks.memberCard.updateManyAndReturn.mockResolvedValue([
        { remainTimes: 2, status: 'exhausted' },
      ]);
      mocks.memberCard.updateMany.mockResolvedValue({ count: 1 });

      await releaseMemberCardReservation(tx, { sessionId: 9 });

      expect(mocks.memberCard.updateMany).toHaveBeenCalledWith({
        where: {
          id: 36,
          status: 'exhausted',
          OR: [{ expiresAt: null }, { expiresAt: { gt: expect.any(Date) } }],
        },
        data: { status: 'active' },
      });
    });

    it('释放后余次仍 <= 0 或非 exhausted 状态时不回写 active', async () => {
      mocks.memberCardTransaction.updateManyAndReturn.mockResolvedValue([
        reservationRow({ deltaTimes: -2 }),
      ]);
      mocks.memberCard.updateManyAndReturn.mockResolvedValueOnce([
        { remainTimes: 0, status: 'exhausted' },
      ]);
      await releaseMemberCardReservation(tx, { sessionId: 9 });

      for (const status of ['active', 'frozen', 'expired', 'voided'] as const) {
        mocks.memberCard.updateManyAndReturn.mockResolvedValueOnce([
          { remainTimes: 4, status },
        ]);
        await releaseMemberCardReservation(tx, { sessionId: 9 });
      }

      expect(mocks.memberCard.updateMany).not.toHaveBeenCalled();
    });

    it('限定 cardId 时把卡范围带进 UPDATE 条件', async () => {
      mocks.memberCardTransaction.updateManyAndReturn.mockResolvedValue([]);

      await releaseMemberCardReservation(tx, { sessionId: 9, cardId: 36 });

      expect(
        mocks.memberCardTransaction.updateManyAndReturn,
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ cardId: 36 }),
        }),
      );
    });
  });
});
