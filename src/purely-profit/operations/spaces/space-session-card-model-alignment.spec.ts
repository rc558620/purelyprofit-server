import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { OpenSpaceSessionDto } from './dto/space-session-open.request.dto';
// 空间开台/结账卡模型对齐回归测试：纯消费扣次、当场选卡模板限制、券卡互斥、释放锁序
import type { Prisma } from '@prisma/client';
import { ensureOpenSessionPayload } from './space-session-open-validation.shared';
import {
  resolveCheckoutAssets,
  applyCheckoutAssets,
} from './space-session-checkout-assets.shared';
import { resolveCheckoutMemberCard } from './space-session-checkout-card.shared';
import { releaseMemberCardReservation } from './space-session-card-release.shared';

interface MockCardRow {
  id: number;
  storeId: number;
  customerId: number;
  cardNo: string;
  kind: string;
  status: string;
  startsAt: Date;
  expiresAt: Date | null;
  remainTimes: number | null;
  usedTimes: number;
  plan: {
    perUseTimes: number;
    usableSpaceTypes: string[];
    usableWeekdays: number[];
    maxGuestPerUse: number | null;
  };
}

const buildTimesCard = (patch: Partial<MockCardRow> = {}): MockCardRow => ({
  id: 11,
  storeId: 3,
  customerId: 9,
  cardNo: 'K11',
  kind: 'times',
  status: 'active',
  startsAt: new Date('2026-01-01T00:00:00.000Z'),
  expiresAt: new Date('2027-01-01T00:00:00.000Z'),
  remainTimes: 4,
  usedTimes: 6,
  plan: {
    perUseTimes: 1,
    usableSpaceTypes: [],
    usableWeekdays: [],
    maxGuestPerUse: null,
  },
  ...patch,
});

const createCardTx = (
  card: MockCardRow,
  options: {
    hasPendingReserve?: boolean;
    guestCount?: number;
    spaceTypeName?: string;
  } = {},
) => {
  const state = {
    remainTimes: card.remainTimes ?? 0,
    usedTimes: card.usedTimes,
    reserveStatus: options.hasPendingReserve ? 'pending' : 'done',
    reserveRemark: '开台预扣次数',
  };
  return {
    state,
    tx: {
      $queryRaw: jest.fn(() => Promise.resolve([{ id: card.id }])),
      memberCard: {
        findFirst: jest.fn(() =>
          Promise.resolve({
            ...card,
            remainTimes: state.remainTimes,
            plan: { ...card.plan },
          }),
        ),
        updateMany: jest.fn(
          (args: { data: { usedTimes?: { increment: number } } }) => {
            if (args.data.usedTimes?.increment) {
              state.usedTimes += args.data.usedTimes.increment;
            }
            return Promise.resolve({ count: 1 });
          },
        ),
        updateManyAndReturn: jest.fn(
          (args: { data: { remainTimes?: { decrement: number } } }) => {
            if (args.data.remainTimes?.decrement) {
              state.remainTimes -= args.data.remainTimes.decrement;
            }
            return Promise.resolve([{ remainTimes: state.remainTimes }]);
          },
        ),
      },
      memberCardTransaction: {
        findFirst: jest.fn(() =>
          Promise.resolve(options.hasPendingReserve ? { id: 99 } : null),
        ),
        updateManyAndReturn: jest.fn(() => {
          if (state.reserveStatus !== 'pending') return Promise.resolve([]);
          state.reserveStatus = 'done';
          state.reserveRemark = '开台卡核销确认';
          return Promise.resolve([{ deltaTimes: -card.plan.perUseTimes }]);
        }),
        create: jest.fn(() => Promise.resolve({ id: 100 })),
      },
      spaceSession: {
        findFirst: jest.fn(() =>
          Promise.resolve({
            guestCount: options.guestCount ?? 2,
            space: {
              type: { id: 1, name: options.spaceTypeName ?? '普通房' },
            },
          }),
        ),
      },
    } as unknown as Prisma.TransactionClient,
  };
};

const baseAssetsInput = {
  baseSettlement: { totalAmount: 50, timeCost: 0, itemsCost: 50 } as never,
  expectedPayable: 50,
};

describe('开台绑卡纯消费模型对齐', () => {
  it('开台绑卡后结账传 member_card 抵扣金额不再误报 0 元上限 400，并正常确认卡次核销', async () => {
    const { tx, state } = createCardTx(buildTimesCard(), {
      hasPendingReserve: true,
    });
    const resolution = await resolveCheckoutAssets(tx, {
      ...baseAssetsInput,
      settlements: [
        { kind: 'member_card', target: 'time_fee', assetId: '11', amount: 50 },
      ],
      session: {
        id: 5,
        storeId: 3,
        customerId: 9,
        activeCardId: 11,
        startTime: new Date(),
      },
    });

    expect(resolution.cardDeductionMoney.toOutputYuan()).toBe(0);
    expect(resolution.payableMoney.toOutputYuan()).toBe(50);
    expect(resolution.card?.hasPendingReserve).toBe(true);

    await applyCheckoutAssets(tx, {
      resolution,
      storeId: 3,
      sessionId: 5,
      saleOrderNo: 'SO-1',
      spaceNameSnapshot: '1号台',
    });

    expect(state.usedTimes).toBe(7);
    expect(state.reserveStatus).toBe('done');
    expect(state.reserveRemark).toBe('开台卡核销确认');
  });

  it('开台未绑卡时当场选卡仍可按 time_fee 正常抵扣金额（不受纯消费豁免影响）', async () => {
    const { tx } = createCardTx(buildTimesCard(), { hasPendingReserve: false });
    const resolution = await resolveCheckoutAssets(tx, {
      baseSettlement: { totalAmount: 88, timeCost: 88, itemsCost: 0 } as never,
      expectedPayable: 38,
      settlements: [
        { kind: 'member_card', target: 'time_fee', assetId: '11', amount: 50 },
      ],
      session: {
        id: 5,
        storeId: 3,
        customerId: 9,
        activeCardId: null,
        startTime: new Date(),
      },
    });

    expect(resolution.cardDeductionMoney.toOutputYuan()).toBe(50);
    expect(resolution.payableMoney.toOutputYuan()).toBe(38);
  });
});

describe('结账当场选卡模板三项限制', () => {
  const weekdayNow = new Date('2026-01-03T12:00:00.000Z'); // 周六，ISO 6

  it('仅限周一使用的卡，周六当场选卡被拒绝；但开台已绑卡确认不受星期限制', async () => {
    const { tx } = createCardTx(
      buildTimesCard({
        plan: { ...buildTimesCard().plan, usableWeekdays: [1] },
      }),
      { hasPendingReserve: false },
    );
    await expect(
      resolveCheckoutMemberCard(tx, {
        storeId: 3,
        sessionId: 5,
        customerId: 9,
        selectedCardId: 11,
        activeCardId: null,
        now: weekdayNow,
      }),
    ).rejects.toThrow('今日不可用');

    const { tx: openBoundTx } = createCardTx(
      buildTimesCard({
        plan: { ...buildTimesCard().plan, usableWeekdays: [1] },
      }),
      { hasPendingReserve: true },
    );
    await expect(
      resolveCheckoutMemberCard(openBoundTx, {
        storeId: 3,
        sessionId: 5,
        customerId: 9,
        selectedCardId: null,
        activeCardId: 11,
        now: weekdayNow,
      }),
    ).resolves.toMatchObject({ cardId: 11, hasPendingReserve: true });
  });

  it('限定空间类型与单次人数不符时当场选卡被拒绝', async () => {
    const { tx: typeTx } = createCardTx(
      buildTimesCard({
        plan: { ...buildTimesCard().plan, usableSpaceTypes: ['VIP房'] },
      }),
      { hasPendingReserve: false, spaceTypeName: '普通房' },
    );
    await expect(
      resolveCheckoutMemberCard(typeTx, {
        storeId: 3,
        sessionId: 5,
        customerId: 9,
        selectedCardId: 11,
        activeCardId: null,
        now: weekdayNow,
      }),
    ).rejects.toThrow('不适用于当前空间类型');

    const { tx: guestTx } = createCardTx(
      buildTimesCard({
        plan: { ...buildTimesCard().plan, maxGuestPerUse: 2 },
      }),
      { hasPendingReserve: false, guestCount: 5 },
    );
    await expect(
      resolveCheckoutMemberCard(guestTx, {
        storeId: 3,
        sessionId: 5,
        customerId: 9,
        selectedCardId: 11,
        activeCardId: null,
        now: weekdayNow,
      }),
    ).rejects.toThrow('单次最多 2 人使用');
  });
});

describe('普通团购券与会员卡互斥、预扣释放锁序', () => {
  it('开台同传会员卡与普通团购券码或券单 ID 时抛 400 二选一拦截', () => {
    expect(() =>
      ensureOpenSessionPayload(
        {
          customerId: 9,
          activeCardId: 36,
          billingMode: 'items',
          prepaidVoucherCode: 'CODE123',
        },
        4,
      ),
    ).toThrow('会员卡与团购券只能二选一');

    expect(() =>
      ensureOpenSessionPayload(
        {
          customerId: 9,
          activeCardId: 36,
          billingMode: 'items',
          voucherOrderId: 77,
        },
        4,
      ),
    ).toThrow('会员卡与团购券只能二选一');
  });

  it('releaseMemberCardReservation 按卡 ID 升序先锁卡行、再更新预扣流水（防 AB-BA 死锁）', async () => {
    const callOrder: string[] = [];
    const tx = {
      memberCardTransaction: {
        findMany: jest
          .fn()
          .mockResolvedValue([{ cardId: 58 }, { cardId: 36 }, { cardId: 36 }]),
        updateManyAndReturn: jest.fn(() => {
          callOrder.push('updateTransactions');
          return [];
        }),
      },
      $queryRaw: jest.fn(() => {
        callOrder.push('lockCard');
        return Promise.resolve([]);
      }),
    } as unknown as Prisma.TransactionClient;

    await releaseMemberCardReservation(tx, { sessionId: 9 });

    expect(callOrder).toEqual(['lockCard', 'lockCard', 'updateTransactions']);
  });
});

describe('结账券抵扣收口与开台 null 穿透加固', () => {
  it('resolveCheckoutAssets 拒绝传入 voucher 抵扣项并提示走既有券流程，不核销券', async () => {
    const { tx } = createCardTx(buildTimesCard());
    await expect(
      resolveCheckoutAssets(tx, {
        baseSettlement: {
          totalAmount: 100,
          timeCost: 0,
          itemsCost: 100,
        } as never,
        expectedPayable: 50,
        settlements: [
          { kind: 'voucher', target: 'items', assetId: 'VC-1', amount: 50 },
        ],
        session: {
          id: 5,
          storeId: 3,
          customerId: 9,
          activeCardId: null,
          startTime: new Date(),
        },
      }),
    ).rejects.toThrow('结账团购券抵扣暂未开放');
    expect(tx.marketingCustomer).toBeUndefined();
  });

  it('OpenSpaceSessionDto 在隐式转换管道下拒绝显式 null 的 customerId / activeCardId，但 undefined 可缺省', () => {
    const opts = { enableImplicitConversion: true };
    expect(
      validateSync(
        plainToInstance(
          OpenSpaceSessionDto,
          { billingMode: 'items', activeCardId: null },
          opts,
        ),
      ).length,
    ).toBeGreaterThan(0);
    expect(
      validateSync(
        plainToInstance(
          OpenSpaceSessionDto,
          { billingMode: 'items', customerId: null },
          opts,
        ),
      ).length,
    ).toBeGreaterThan(0);
    expect(
      validateSync(
        plainToInstance(
          OpenSpaceSessionDto,
          { billingMode: 'items', activeCardId: undefined },
          opts,
        ),
      ),
    ).toHaveLength(0);
  });
});
