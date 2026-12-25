import { BadRequestException } from '@nestjs/common';
import { mergeSessionItems } from './space-session-items.shared';
import { buildSettlementSessionItemRows } from './space-session-settlement-order.shared';
import {
  assertSpacePackageCheckoutPayload,
  calcSpacePackageFeeFen,
  hasPackagePaidGrouponMarker,
  isPackagePaidOnlyCheckout,
  isSpacePackageSession,
  resolveSpacePackageSettlement,
} from './space-session-package-settlement.shared';
import type {
  SpaceSessionItemRecord,
  SpaceSessionSettlement,
} from './space-sessions.types';

const PACKAGE_SESSION = {
  voucherOrderId: 501,
  packageSpacePolicy: 'included_minutes',
} as const;

describe('空间套餐结账校验', () => {
  it('套餐会话禁止按一口价/固定台位费结算', () => {
    expect(() =>
      assertSpacePackageCheckoutPayload({
        session: PACKAGE_SESSION,
        payload: { timeFeeMode: 'unit_price' },
      }),
    ).toThrow(BadRequestException);
    expect(() =>
      assertSpacePackageCheckoutPayload({
        session: PACKAGE_SESSION,
        payload: { countdownFeeMode: 'fixed' },
      }),
    ).toThrow(BadRequestException);
    expect(() =>
      assertSpacePackageCheckoutPayload({
        session: PACKAGE_SESSION,
        payload: { timeFeeMode: 'timed' },
      }),
    ).not.toThrow();
  });

  it('套餐会话禁止叠加会员卡/第二张团购券/手工预付或旧平台券字段，余额仍允许', () => {
    expect(() =>
      assertSpacePackageCheckoutPayload({
        session: PACKAGE_SESSION,
        payload: {
          settlements: [{ kind: 'member_card' }, { kind: 'balance' }],
        },
      }),
    ).toThrow(BadRequestException);
    expect(() =>
      assertSpacePackageCheckoutPayload({
        session: PACKAGE_SESSION,
        payload: { settlements: [{ kind: 'voucher' }] },
      }),
    ).toThrow(BadRequestException);
    expect(() =>
      assertSpacePackageCheckoutPayload({
        session: PACKAGE_SESSION,
        payload: { paymentMethod: 'groupon_voucher' },
      }),
    ).toThrow(BadRequestException);
    expect(() =>
      assertSpacePackageCheckoutPayload({
        session: PACKAGE_SESSION,
        payload: { grouponCode: 'MT001', voucherPlatform: 'meituan' },
      }),
    ).toThrow(BadRequestException);
    expect(() =>
      assertSpacePackageCheckoutPayload({
        session: PACKAGE_SESSION,
        payload: { activeCardId: 8 },
      }),
    ).toThrow(BadRequestException);
    expect(() =>
      assertSpacePackageCheckoutPayload({
        session: PACKAGE_SESSION,
        payload: {
          settlements: [{ kind: 'balance' }],
          paymentMethod: 'wechat',
        },
      }),
    ).not.toThrow();
  });

  it('套餐零应收允许团购已付标记，但仍禁止券面字段与会员卡叠加', () => {
    expect(() =>
      assertSpacePackageCheckoutPayload({
        session: PACKAGE_SESSION,
        payload: { paymentMethod: 'groupon_voucher' },
        allowPackagePaidGroupon: true,
      }),
    ).not.toThrow();
    expect(() =>
      assertSpacePackageCheckoutPayload({
        session: PACKAGE_SESSION,
        payload: {
          paymentMethod: 'groupon_voucher',
          grouponCode: 'MT001',
          grouponPlatform: 'meituan',
        },
        allowPackagePaidGroupon: true,
      }),
    ).toThrow(BadRequestException);
    expect(() =>
      assertSpacePackageCheckoutPayload({
        session: PACKAGE_SESSION,
        payload: {
          paymentMethod: 'groupon_voucher',
          settlements: [{ kind: 'member_card' }],
        },
        allowPackagePaidGroupon: true,
      }),
    ).toThrow(BadRequestException);
  });

  it('套餐零应收判定与团购已付标记识别', () => {
    expect(isPackagePaidOnlyCheckout(PACKAGE_SESSION, 0)).toBe(true);
    expect(isPackagePaidOnlyCheckout(PACKAGE_SESSION, 74.8)).toBe(false);
    expect(
      isPackagePaidOnlyCheckout(
        { voucherOrderId: null, packageSpacePolicy: null },
        0,
      ),
    ).toBe(false);
    expect(
      hasPackagePaidGrouponMarker({ paymentMethod: 'groupon_voucher' }),
    ).toBe(true);
    expect(hasPackagePaidGrouponMarker({ paymentMethod: 'wechat' })).toBe(
      false,
    );
  });

  it('非套餐会话不触发套餐互斥校验', () => {
    expect(() =>
      assertSpacePackageCheckoutPayload({
        session: { voucherOrderId: null, packageSpacePolicy: null },
        payload: {
          timeFeeMode: 'unit_price',
          settlements: [{ kind: 'member_card' }],
          paymentMethod: 'groupon_voucher',
        },
      }),
    ).not.toThrow();
    expect(
      isSpacePackageSession({
        voucherOrderId: null,
        packageSpacePolicy: null,
      }),
    ).toBe(false);
  });
});

describe('套餐空间费毫秒口径', () => {
  const start = new Date('2026-12-20T10:00:00.000Z').getTime();

  it('含时超时边界与整数分向上取整', () => {
    const base = {
      policy: 'included_minutes' as const,
      includedMinutes: 180,
      hourlyRateFen: 6000,
      startTimeMs: start,
    };
    expect(
      calcSpacePackageFeeFen({
        ...base,
        checkoutAtMs: start + (179 * 60 + 59) * 1000,
      }),
    ).toEqual({ chargedMinutes: 0, feeFen: 0 });
    expect(
      calcSpacePackageFeeFen({
        ...base,
        checkoutAtMs: start + 180 * 60_000,
      }),
    ).toEqual({ chargedMinutes: 0, feeFen: 0 });
    expect(
      calcSpacePackageFeeFen({
        ...base,
        checkoutAtMs: start + 180 * 60_000 + 1,
      }),
    ).toEqual({ chargedMinutes: 1, feeFen: 100 });
    expect(
      calcSpacePackageFeeFen({
        ...base,
        checkoutAtMs: start + 210 * 60_000,
      }),
    ).toEqual({ chargedMinutes: 30, feeFen: 3000 });
  });

  it('另计空间费从 0 分钟起算，非含时规则恒为 0', () => {
    expect(
      calcSpacePackageFeeFen({
        policy: 'separately_timed',
        includedMinutes: null,
        hourlyRateFen: 6000,
        startTimeMs: start,
        checkoutAtMs: start + 30 * 60_000,
      }),
    ).toEqual({ chargedMinutes: 30, feeFen: 3000 });
    expect(
      calcSpacePackageFeeFen({
        policy: 'waived',
        includedMinutes: null,
        hourlyRateFen: null,
        startTimeMs: start,
        checkoutAtMs: start + 300 * 60_000,
      }),
    ).toEqual({ chargedMinutes: 0, feeFen: 0 });
  });

  it('套餐快照缺失/非法时直接报错，不静默退化', () => {
    expect(() =>
      resolveSpacePackageSettlement({
        session: {
          voucherOrderId: 501,
          packageSpacePolicy: 'included_minutes',
          packageIncludedMinutes: null,
          packageHourlyRateFen: 6000,
          packagePaidAmountFen: 39800,
          packageCostFen: null,
          packageNameSnapshot: '欢聚套餐',
          startTime: new Date(start),
        },
        checkoutAt: start + 60_000,
      }),
    ).toThrow(BadRequestException);
  });
});

describe('加单/结账重写保留来源标记', () => {
  const baseItem = (
    overrides: Partial<SpaceSessionItemRecord> = {},
  ): SpaceSessionItemRecord => ({
    productId: '201',
    productName: '百威啤酒',
    categoryName: '酒水',
    salePrice: 12,
    profit: 5,
    quantity: 1,
    lineTotal: 12,
    sourceType: 'member_self_order',
    sourceChannel: 'wechat',
    sourceOrderNo: 'SO1',
    sourceOrderItemId: 1,
    ...overrides,
  });

  it('同商品不同来源订单/渠道的自助下单行不合并，保留各自溯源', () => {
    const merged = mergeSessionItems(
      [baseItem()],
      [
        baseItem({ sourceOrderNo: 'SO2', sourceOrderItemId: 2 }),
        baseItem({ sourceChannel: 'balance' }),
        {
          ...baseItem(),
          sourceType: null,
          sourceChannel: null,
          sourceOrderNo: null,
          sourceOrderItemId: null,
        },
      ],
    );
    expect(merged).toHaveLength(4);
    const manual = mergeSessionItems(
      [
        {
          ...baseItem(),
          sourceType: null,
          sourceChannel: null,
          sourceOrderNo: null,
          sourceOrderItemId: null,
        },
      ],
      [
        {
          ...baseItem(),
          sourceType: null,
          sourceChannel: null,
          sourceOrderNo: null,
          sourceOrderItemId: null,
        },
      ],
    );
    expect(manual).toHaveLength(1);
    expect(manual[0]?.quantity).toBe(2);
  });

  it('结账重写会话明细保留 sourceChannel', () => {
    const settlement = {
      orderItems: [baseItem(), { ...baseItem(), productId: '202' }],
    } as unknown as SpaceSessionSettlement;
    const rows = buildSettlementSessionItemRows(9, settlement);
    expect(rows.map((row) => row.sourceChannel)).toEqual(['wechat', 'wechat']);
  });
});
