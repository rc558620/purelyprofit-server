import { Money } from '../../../../shared/money.utils';
import { buildSpaceSessionSettlement } from '../space-session-settlement.shared';
import type {
  SpaceSessionSettlementRecord,
  SpaceSessionItemRecord,
  SpaceSessionRenewRecord,
} from '../space-sessions.types';

// ---------- helpers ----------

const BASE_TIME = new Date('2024-06-01T10:00:00.000Z');

const makeSession = (
  overrides: Partial<SpaceSessionSettlementRecord> = {},
): SpaceSessionSettlementRecord =>
  ({
    id: 1,
    storeId: 1,
    spaceId: 1,
    space: {
      id: 1,
      name: 'A台',
      enableDirtyRoom: false,
      type: { name: '台球台' },
    },
    reservationId: null,
    guestName: null,
    guestPhone: null,
    guestCount: null,
    startTime: BASE_TIME,
    endTime: null,
    billingMode: 'timed' as const,
    hourlyRate: 6800, // 68元/时 → DB存6800分
    timeCost: null,
    countdownMinutes: null,
    autoCheckout: null,
    prepaidPaymentMethod: null,
    prepaidCustomerPaymentMethod: null,
    prepaidSettlementChannel: null,
    prepaidGrouponCode: null,
    prepaidGrouponPlatform: null,
    prepaidVoucherCode: null,
    prepaidVoucherPlatform: null,
    prepaidNote: null,
    prepaidAmount: null,
    prepaidVoucherFaceAmount: null,
    sessionItems: [],
    itemsCost: 0,
    sessionRenewRecords: [],
    status: 'active' as const,
    saleOrderId: null,
    createdAt: BASE_TIME,
    updatedAt: BASE_TIME,
    ...overrides,
  }) as unknown as SpaceSessionSettlementRecord;

const NO_ITEMS: SpaceSessionItemRecord[] = [];
const NO_RENEW: SpaceSessionRenewRecord[] = [];

// ---------- 空间套餐结算（含时/另计毫秒口径 + 父行/已付行） ----------

describe('buildSpaceSessionSettlement — 空间套餐', () => {
  const makePackageSession = (
    overrides: Partial<SpaceSessionSettlementRecord> = {},
  ) =>
    makeSession({
      billingMode: 'items' as const,
      hourlyRate: null,
      voucherOrderId: 501,
      packageSpacePolicy: 'included_minutes',
      packageIncludedMinutes: 180,
      packageHourlyRateFen: 6000,
      packagePaidAmountFen: 39800,
      packageCostFen: 12000,
      packageNameSnapshot: '欢聚套餐',
      ...overrides,
    });

  it('不收/免空间费：空间费为 0，套餐消费父行与等额已付行相消，只计营业额一次', () => {
    for (const policy of ['no_fee', 'waived'] as const) {
      const result = buildSpaceSessionSettlement({
        session: makePackageSession({
          packageSpacePolicy: policy,
          packageIncludedMinutes: null,
          packageHourlyRateFen: null,
        }),
        checkoutAt: BASE_TIME.getTime() + 90 * 60 * 1000,
        payload: {},
        items: NO_ITEMS,
        renewRecords: NO_RENEW,
      });
      expect(result.timeCost).toBe(0);
      expect(result.packageConsumption).toBe(398);
      expect(result.totalAmount).toBe(0);
      expect(result.grossRevenue).toBe(398);
      expect(result.grossProfit).toBe(278);
      expect(result.totalQuantity).toBe(0);
      expect(
        result.orderItems.find(
          (item) => item.productId === 'SYS_PACKAGE_CONSUMPTION',
        ),
      ).toMatchObject({
        productName: '欢聚套餐（团购套餐）',
        categoryName: '团购套餐',
        salePrice: 398,
        profit: 278,
        quantity: 1,
      });
      expect(
        result.orderItems.find((item) => item.productId === 'SYS_PACKAGE_PAID'),
      ).toMatchObject({ productName: '团购套餐已付', salePrice: -398 });
      expect(
        result.orderItems.some(
          (item) =>
            item.productId === 'SYS_PREPAID_DEDUCTION' ||
            item.productId === 'SYS_RENEW_DEDUCTION' ||
            item.productId === 'SYS_TIME_BILLING',
        ),
      ).toBe(false);
    }
  });

  it('含时 180 分钟：179分59秒/正好180分钟收 0，180分钟+1毫秒收 1 元，210分钟收 30 元', () => {
    const buildAt = (offsetMs: number) =>
      buildSpaceSessionSettlement({
        session: makePackageSession(),
        checkoutAt: BASE_TIME.getTime() + offsetMs,
        payload: {},
        items: NO_ITEMS,
        renewRecords: NO_RENEW,
      });
    expect(buildAt(179 * 60_000 + 59_000).timeCost).toBe(0);
    expect(buildAt(180 * 60_000).timeCost).toBe(0);
    expect(buildAt(180 * 60_000 + 1).timeCost).toBe(1);
    expect(buildAt(210 * 60_000).timeCost).toBe(30);
  });

  it('含时超时 + 加购：现场应收只收超时与加购，套餐已付不抵超时费', () => {
    const items: SpaceSessionItemRecord[] = [
      {
        productId: 'P1',
        productName: '百威啤酒',
        categoryName: '酒水',
        salePrice: 12,
        profit: 5,
        quantity: 2,
        lineTotal: 24,
      },
    ];
    const result = buildSpaceSessionSettlement({
      session: makePackageSession(),
      checkoutAt: BASE_TIME.getTime() + 210 * 60 * 1000,
      payload: {},
      items,
      renewRecords: NO_RENEW,
    });
    expect(result.timeCost).toBe(30);
    expect(result.itemsCost).toBe(24);
    expect(result.totalAmount).toBe(54);
    expect(result.packageConsumption).toBe(398);
    // 营业额 = 套餐已付 398 + 加购 24 + 超时空间费 30
    expect(result.grossRevenue).toBe(452);
    // 利润 = 套餐(398-120) + 加购 10 + 空间费 30
    expect(result.grossProfit).toBe(318);
    expect(
      result.orderItems.find((item) => item.productId === 'SYS_PACKAGE_PAID')
        ?.salePrice,
    ).toBe(-398);
  });

  it('另计空间费：按全程计时收费，30 分钟 60元/小时收 30 元', () => {
    const result = buildSpaceSessionSettlement({
      session: makePackageSession({
        packageSpacePolicy: 'separately_timed',
        packageIncludedMinutes: 0,
        packageHourlyRateFen: 6000,
      }),
      checkoutAt: BASE_TIME.getTime() + 30 * 60 * 1000,
      payload: {},
      items: NO_ITEMS,
      renewRecords: NO_RENEW,
    });
    expect(result.timeCost).toBe(30);
    expect(result.totalAmount).toBe(30);
    expect(
      result.orderItems.find(
        (item) => item.productId === 'SYS_PACKAGE_SPACE_FEE',
      ),
    ).toMatchObject({ productName: '空间费用 30分钟', salePrice: 30 });
    expect(result.grossRevenue).toBe(428);
    expect(result.grossProfit).toBe(278 + 30);
  });

  it('0 元套餐：现场收 0，成本仍按整包扣一次', () => {
    const result = buildSpaceSessionSettlement({
      session: makePackageSession({
        packageSpacePolicy: 'waived',
        packageIncludedMinutes: null,
        packageHourlyRateFen: null,
        packagePaidAmountFen: 0,
      }),
      checkoutAt: BASE_TIME.getTime() + 30 * 60 * 1000,
      payload: {},
      items: NO_ITEMS,
      renewRecords: NO_RENEW,
    });
    expect(result.packageConsumption).toBe(0);
    expect(result.totalAmount).toBe(0);
    expect(result.grossRevenue).toBe(0);
    expect(result.grossProfit).toBe(-120);
    expect(
      result.orderItems.some((item) => item.productId === 'SYS_PACKAGE_PAID'),
    ).toBe(false);
  });

  it('套餐 + 自助下单已付 + 手工加购：只收未付加购，套餐不重复贡献商品件数', () => {
    const items: SpaceSessionItemRecord[] = [
      {
        productId: 'P1',
        productName: '百威啤酒',
        categoryName: '酒水',
        salePrice: 12,
        profit: 5,
        quantity: 2,
        lineTotal: 24,
        sourceType: 'member_self_order',
        sourceChannel: 'wechat',
        sourceOrderNo: 'SO1',
      },
      {
        productId: 'P2',
        productName: '薯片',
        categoryName: '零食',
        salePrice: 10,
        profit: 4,
        quantity: 1,
        lineTotal: 10,
      },
    ];
    const result = buildSpaceSessionSettlement({
      session: makePackageSession({
        packageSpacePolicy: 'waived',
        packageIncludedMinutes: null,
        packageHourlyRateFen: null,
      }),
      checkoutAt: BASE_TIME.getTime() + 30 * 60 * 1000,
      payload: {},
      items,
      renewRecords: NO_RENEW,
    });
    expect(result.selfOrderDeduction).toBe(24);
    expect(result.totalAmount).toBe(10);
    expect(result.grossRevenue).toBe(408);
    expect(result.totalQuantity).toBe(3);
  });
});

// ---------- timed 模式 ----------

describe('buildSpaceSessionSettlement — timed 模式', () => {
  it('1 分钟 → 按 1 分钟计费，金额向上取整到分', () => {
    const checkoutAt = BASE_TIME.getTime() + 30 * 1000; // 30秒
    const result = buildSpaceSessionSettlement({
      session: makeSession(),
      checkoutAt,
      payload: {},
      items: NO_ITEMS,
      renewRecords: NO_RENEW,
    });
    // 1分钟 / 60 * 68 = 1.1333... 向上取整到分 → 1.14
    expect(result.timeCost).toBe(1.14);
    expect(result.durationMinutes).toBe(1);
  });

  it('60 分钟 → 刚好1小时，金额 = hourlyRate', () => {
    const checkoutAt = BASE_TIME.getTime() + 60 * 60 * 1000;
    const result = buildSpaceSessionSettlement({
      session: makeSession(),
      checkoutAt,
      payload: {},
      items: NO_ITEMS,
      renewRecords: NO_RENEW,
    });
    expect(result.timeCost).toBe(68);
    expect(result.totalAmount).toBe(68);
  });

  it('90 分钟 → 1.5小时 × 68 = 102', () => {
    const checkoutAt = BASE_TIME.getTime() + 90 * 60 * 1000;
    const result = buildSpaceSessionSettlement({
      session: makeSession(),
      checkoutAt,
      payload: {},
      items: NO_ITEMS,
      renewRecords: NO_RENEW,
    });
    expect(result.timeCost).toBe(102);
  });

  it('59 分钟 → 向上取整为 59 分钟', () => {
    const checkoutAt = BASE_TIME.getTime() + 59 * 60 * 1000;
    const result = buildSpaceSessionSettlement({
      session: makeSession(),
      checkoutAt,
      payload: {},
      items: NO_ITEMS,
      renewRecords: NO_RENEW,
    });
    expect(result.durationMinutes).toBe(59);
  });

  it('61 分钟 → 向上取整为 61 分钟', () => {
    const checkoutAt = BASE_TIME.getTime() + 61 * 60 * 1000;
    const result = buildSpaceSessionSettlement({
      session: makeSession(),
      checkoutAt,
      payload: {},
      items: NO_ITEMS,
      renewRecords: NO_RENEW,
    });
    expect(result.durationMinutes).toBe(61);
  });
});

// ---------- items 模式（无台位费） ----------

describe('buildSpaceSessionSettlement — items 模式', () => {
  it('items 模式不收台位费', () => {
    const checkoutAt = BASE_TIME.getTime() + 60 * 60 * 1000;
    const items: SpaceSessionItemRecord[] = [
      {
        productId: 'P1',
        productName: '可乐',
        categoryName: '饮品',
        salePrice: 10,
        profit: 5,
        quantity: 2,
        lineTotal: 20,
      },
    ];
    const result = buildSpaceSessionSettlement({
      session: makeSession({ billingMode: 'items' as const, hourlyRate: null }),
      checkoutAt,
      payload: {},
      items,
      renewRecords: NO_RENEW,
    });
    expect(result.timeCost).toBe(0);
    expect(result.itemsCost).toBe(20);
    expect(result.totalAmount).toBe(20);
  });
});

// ---------- 续费抵扣 ----------

describe('buildSpaceSessionSettlement — 续费抵扣', () => {
  it('timed 模式有续费记录时应抵扣', () => {
    const checkoutAt = BASE_TIME.getTime() + 60 * 60 * 1000;
    const renewRecords: SpaceSessionRenewRecord[] = [
      {
        id: 'rn_1',
        amount: 30,
        addedMinutes: 26,
        paymentMethod: 'cash' as const,
        renewedAt: Date.now(),
      },
    ];
    const result = buildSpaceSessionSettlement({
      session: makeSession(),
      checkoutAt,
      payload: {},
      items: NO_ITEMS,
      renewRecords,
    });
    expect(result.timeCost).toBe(68);
    expect(result.renewDeduction).toBe(30);
    expect(result.totalAmount).toBe(38);
  });

  it('mixed 模式有续费记录时应抵扣', () => {
    const checkoutAt = BASE_TIME.getTime() + 60 * 60 * 1000;
    const items: SpaceSessionItemRecord[] = [
      {
        productId: 'P1',
        productName: '可乐',
        categoryName: '饮品',
        salePrice: 10,
        profit: 5,
        quantity: 2,
        lineTotal: 20,
      },
    ];
    const renewRecords: SpaceSessionRenewRecord[] = [
      {
        id: 'rn_1',
        amount: 30,
        addedMinutes: 26,
        paymentMethod: 'cash' as const,
        renewedAt: Date.now(),
      },
    ];
    const result = buildSpaceSessionSettlement({
      session: makeSession({ billingMode: 'mixed' as const }),
      checkoutAt,
      payload: {},
      items,
      renewRecords,
    });
    expect(result.timeCost).toBe(68);
    expect(result.itemsCost).toBe(20);
    expect(result.renewDeduction).toBe(30);
    expect(result.totalAmount).toBe(58); // 68 + 20 - 30 = 58
  });
});

// ---------- 预付款 ----------

describe('buildSpaceSessionSettlement — 预付款', () => {
  it('有预付金额时应抵扣', () => {
    const checkoutAt = BASE_TIME.getTime() + 60 * 60 * 1000;
    const result = buildSpaceSessionSettlement({
      session: makeSession({ prepaidAmount: 2000 }), // 20元 → DB存2000分
      checkoutAt,
      payload: {},
      items: NO_ITEMS,
      renewRecords: NO_RENEW,
    });
    expect(result.prepaidDeduction).toBe(20);
    expect(result.totalAmount).toBe(48);
  });

  it('items 模式也应扣减预付', () => {
    const checkoutAt = BASE_TIME.getTime() + 60 * 60 * 1000;
    const items: SpaceSessionItemRecord[] = [
      {
        productId: 'P1',
        productName: '可乐',
        categoryName: '饮品',
        salePrice: 10,
        profit: 5,
        quantity: 1,
        lineTotal: 10,
      },
    ];
    const result = buildSpaceSessionSettlement({
      session: makeSession({
        billingMode: 'items' as const,
        hourlyRate: null,
        prepaidAmount: 2000,
      }),
      checkoutAt,
      payload: {},
      items,
      renewRecords: NO_RENEW,
    });
    expect(result.prepaidDeduction).toBe(20);
    expect(result.totalAmount).toBe(-10); // 10 - 20 = -10
  });
});

// ---------- 纯消费 + 开台团购券（券面双行） ----------

describe('buildSpaceSessionSettlement — 纯消费模式开台团购券', () => {
  const GROUPON_ITEMS: SpaceSessionItemRecord[] = [
    {
      productId: 'P1',
      productName: '橙汁',
      categoryName: '饮品',
      salePrice: 88,
      profit: 40,
      quantity: 1,
      lineTotal: 88,
    },
  ];

  const buildItemsSession = (
    overrides: Partial<SpaceSessionSettlementRecord> = {},
  ) =>
    makeSession({
      billingMode: 'items' as const,
      hourlyRate: null,
      prepaidVoucherCode: 'VC001',
      prepaidVoucherFaceAmount: 18870, // 188.70 元 → DB 存 18870 分
      ...overrides,
    });

  it('券单无成本快照（历史数据）→ 券面行利润保持「利润 = 券面」原口径', () => {
    const result = buildSpaceSessionSettlement({
      session: buildItemsSession(),
      checkoutAt: BASE_TIME.getTime() + 60 * 60 * 1000,
      payload: {},
      items: GROUPON_ITEMS,
      renewRecords: NO_RENEW,
      voucherProductName: '分手大师',
      voucherCost: { unitPriceFen: 18870, unitCostFen: null },
    });

    const voucherRow = result.orderItems.find(
      (item) => item.productId === 'SYS_GROUPON_VOUCHER',
    );
    expect(voucherRow?.profit).toBe(188.7);
  });

  it('券面行利润 = 券面 - 商品成本（188.70 - 80 = 108.70）', () => {
    const result = buildSpaceSessionSettlement({
      session: buildItemsSession(),
      checkoutAt: BASE_TIME.getTime() + 60 * 60 * 1000,
      payload: {},
      items: GROUPON_ITEMS,
      renewRecords: NO_RENEW,
      voucherProductName: '分手大师',
      voucherCost: { unitPriceFen: 18870, unitCostFen: 8000 },
    });

    const voucherRow = result.orderItems.find(
      (item) => item.productId === 'SYS_GROUPON_VOUCHER',
    );
    // 营收不受影响，只修正利润口径
    expect(voucherRow?.salePrice).toBe(188.7);
    expect(voucherRow?.lineTotal).toBe(188.7);
    expect(voucherRow?.profit).toBe(108.7);
    // 合计/营业额口径保持不变
    expect(result.totalAmount).toBe(88);
    expect(result.voucherConsumption).toBe(188.7);
  });

  it('一次核销 2 张券 → 成本按件数翻倍（188.70 - 80×2 = 28.70）', () => {
    const result = buildSpaceSessionSettlement({
      // 券面 188.70 = 2 张单价 94.35 的券
      session: buildItemsSession({ prepaidVoucherFaceAmount: 18870 }),
      checkoutAt: BASE_TIME.getTime() + 60 * 60 * 1000,
      payload: {},
      items: GROUPON_ITEMS,
      renewRecords: NO_RENEW,
      voucherProductName: '分手大师',
      voucherCost: { unitPriceFen: 9435, unitCostFen: 8000 },
    });

    const voucherRow = result.orderItems.find(
      (item) => item.productId === 'SYS_GROUPON_VOUCHER',
    );
    expect(voucherRow?.profit).toBe(28.7);
  });

  it('券面低于成本 → 利润如实为负（亏损核销）', () => {
    const result = buildSpaceSessionSettlement({
      session: buildItemsSession(),
      checkoutAt: BASE_TIME.getTime() + 60 * 60 * 1000,
      payload: {},
      items: GROUPON_ITEMS,
      renewRecords: NO_RENEW,
      voucherProductName: '分手大师',
      voucherCost: { unitPriceFen: 18870, unitCostFen: 20000 },
    });

    const voucherRow = result.orderItems.find(
      (item) => item.productId === 'SYS_GROUPON_VOUCHER',
    );
    expect(voucherRow?.salePrice).toBe(188.7);
    expect(voucherRow?.profit).toBe(-11.3);
  });

  it('券面生成正向消费行，与负向已付行等额相消 → 合计等于本次点单金额', () => {
    const result = buildSpaceSessionSettlement({
      session: buildItemsSession(),
      checkoutAt: BASE_TIME.getTime() + 60 * 60 * 1000,
      payload: {},
      items: GROUPON_ITEMS,
      renewRecords: NO_RENEW,
      voucherProductName: '分手大师',
    });

    expect(result.voucherConsumption).toBe(188.7);
    expect(result.prepaidDeduction).toBe(188.7);
    // 88（点单）+ 188.7（券面消费）- 188.7（券已付）= 88，不再出现「应退金额」
    expect(result.totalAmount).toBe(88);
    expect(result.itemsCost).toBe(88);

    const voucherRow = result.orderItems.find(
      (item) => item.productId === 'SYS_GROUPON_VOUCHER',
    );
    expect(voucherRow).toBeDefined();
    expect(voucherRow?.productName).toBe('分手大师（团购券）');
    expect(voucherRow?.salePrice).toBe(188.7);
    expect(voucherRow?.lineTotal).toBe(188.7);
    // 券面行不是真实商品销量
    expect(result.totalQuantity).toBe(1);
    // 营业额口径（列表口径）= 净额 + 券面：券面不能被负向抵扣行抹掉，
    // 否则看板 / 统计卡 / 护理档案会显示为 0
    expect(result.totalRevenue).toBe(88);
    expect(result.grossRevenue).toBeCloseTo(276.7, 2);
    expect(result.grossProfit).toBeCloseTo(40 + 188.7, 2);
  });

  it('券面大于本次消费：客人现场付 0，不退钱也不重复收', () => {
    const result = buildSpaceSessionSettlement({
      session: buildItemsSession({ prepaidVoucherFaceAmount: 18870 }),
      checkoutAt: BASE_TIME.getTime() + 60 * 60 * 1000,
      payload: {},
      items: NO_ITEMS,
      renewRecords: NO_RENEW,
    });

    expect(result.voucherConsumption).toBe(188.7);
    expect(result.totalAmount).toBe(0);
  });

  it('无券码时不生成券面消费行（行为与改动前一致）', () => {
    const result = buildSpaceSessionSettlement({
      session: buildItemsSession({ prepaidVoucherCode: null }),
      checkoutAt: BASE_TIME.getTime() + 60 * 60 * 1000,
      payload: {},
      items: GROUPON_ITEMS,
      renewRecords: NO_RENEW,
    });

    expect(result.voucherConsumption).toBe(0);
    expect(
      result.orderItems.some(
        (item) => item.productId === 'SYS_GROUPON_VOUCHER',
      ),
    ).toBe(false);
  });

  it('非纯消费模式不生成券面消费行（台位费已按券程口径计入，避免重复计收入）', () => {
    const result = buildSpaceSessionSettlement({
      session: makeSession({
        billingMode: 'timed' as const,
        prepaidVoucherCode: 'VC001',
        prepaidVoucherFaceAmount: 18870,
      }),
      checkoutAt: BASE_TIME.getTime() + 60 * 60 * 1000,
      payload: {},
      items: NO_ITEMS,
      renewRecords: NO_RENEW,
    });

    expect(result.voucherConsumption).toBe(0);
    expect(
      result.orderItems.some(
        (item) => item.productId === 'SYS_GROUPON_VOUCHER',
      ),
    ).toBe(false);
    expect(result.totalAmount).toBeCloseTo(68 - 188.7, 2);
  });
});

// ---------- 混合消费 ----------

describe('buildSpaceSessionSettlement — 混合消费', () => {
  it('台位费 + 商品 + 续费抵扣 + 预付款', () => {
    const checkoutAt = BASE_TIME.getTime() + 60 * 60 * 1000;
    const items: SpaceSessionItemRecord[] = [
      {
        productId: 'P1',
        productName: '可乐',
        categoryName: '饮品',
        salePrice: 10,
        profit: 5,
        quantity: 2,
        lineTotal: 20,
      },
    ];
    const renewRecords: SpaceSessionRenewRecord[] = [
      {
        id: 'rn_1',
        amount: 30,
        addedMinutes: 26,
        paymentMethod: 'cash' as const,
        renewedAt: Date.now(),
      },
    ];
    const result = buildSpaceSessionSettlement({
      session: makeSession({ prepaidAmount: 1000 }), // 10元
      checkoutAt,
      payload: {},
      items,
      renewRecords,
    });
    expect(result.timeCost).toBe(68);
    expect(result.itemsCost).toBe(20);
    expect(result.renewDeduction).toBe(30);
    expect(result.prepaidDeduction).toBe(10);
    expect(result.totalAmount).toBe(48);
  });
});

// ---------- 自助下单（已在线支付商品）抵扣 ----------

describe('buildSpaceSessionSettlement — 自助下单抵扣', () => {
  it('member_self_order 行生成等额抵扣行，冲减金额与利润', () => {
    const checkoutAt = BASE_TIME.getTime() + 60 * 60 * 1000;
    const items: SpaceSessionItemRecord[] = [
      {
        productId: 'P1',
        productName: '可乐',
        categoryName: '饮品',
        salePrice: 12,
        profit: 4,
        quantity: 2,
        lineTotal: 24,
        sourceType: 'member_self_order',
        sourceOrderNo: 'SF20240101001',
      },
      {
        productId: 'P2',
        productName: '薯片',
        categoryName: '零食',
        salePrice: 30,
        profit: 10,
        quantity: 1,
        lineTotal: 30,
      },
    ];
    const result = buildSpaceSessionSettlement({
      session: makeSession(),
      checkoutAt,
      payload: {},
      items,
      renewRecords: NO_RENEW,
    });
    // 台位费 68 + 商品 54 - 自助下单抵扣 24 = 98
    expect(result.timeCost).toBe(68);
    expect(result.itemsCost).toBe(54);
    expect(result.selfOrderDeduction).toBe(24);
    expect(result.totalAmount).toBe(98);
    expect(result.totalRevenue).toBe(98);
    // 台位费利润 68 + 商品利润(8+10) - 自助下单行利润 8 = 78
    expect(result.totalProfit).toBe(78);

    const deductionRows = result.orderItems.filter(
      (item) => item.productId === 'SYS_SELF_ORDER_DEDUCTION',
    );
    expect(deductionRows).toHaveLength(1);
    // 抵扣明细行：productName =「商品名 · 自助下单抵扣」
    expect(deductionRows[0]?.productName).toBe('可乐 · 自助下单抵扣');
    expect(deductionRows[0]?.salePrice).toBe(-24);
    expect(deductionRows[0]?.profit).toBe(-8);
    expect(deductionRows[0]?.lineTotal).toBe(-24);
    expect(deductionRows[0]?.quantity).toBe(1);
  });

  it('多个 member_self_order 行 → 按商品拆成多条抵扣明细，总额不变', () => {
    const checkoutAt = BASE_TIME.getTime() + 60 * 60 * 1000;
    const items: SpaceSessionItemRecord[] = [
      {
        productId: 'P1',
        productName: '橙汁',
        categoryName: '饮品',
        salePrice: 44,
        profit: 10,
        quantity: 1,
        lineTotal: 44,
        sourceType: 'member_self_order',
        sourceOrderNo: 'SF20240101001',
      },
      {
        productId: 'P2',
        productName: '西瓜',
        categoryName: '果盘',
        salePrice: 34,
        profit: 8,
        quantity: 1,
        lineTotal: 34,
        sourceType: 'member_self_order',
        sourceOrderNo: 'SF20240101001',
      },
      {
        productId: 'P3',
        productName: '薯片',
        categoryName: '零食',
        salePrice: 30,
        profit: 10,
        quantity: 1,
        lineTotal: 30,
      },
    ];
    const result = buildSpaceSessionSettlement({
      session: makeSession(),
      checkoutAt,
      payload: {},
      items,
      renewRecords: NO_RENEW,
    });
    const deductionRows = result.orderItems.filter(
      (item) => item.productId === 'SYS_SELF_ORDER_DEDUCTION',
    );
    expect(deductionRows).toHaveLength(2);
    expect(deductionRows.map((row) => row.productName)).toEqual([
      '橙汁 · 自助下单抵扣',
      '西瓜 · 自助下单抵扣',
    ]);
    expect(deductionRows.map((row) => row.salePrice)).toEqual([-44, -34]);
    // 抵扣总额 = 44 + 34 = 78，与拆分前总和一致
    expect(result.selfOrderDeduction).toBe(78);
    // 台位费 68 + 商品 108 - 抵扣 78 = 98
    expect(result.totalAmount).toBe(98);
  });

  it('无 member_self_order 行时不生成抵扣行，selfOrderDeduction 为 0', () => {
    const checkoutAt = BASE_TIME.getTime() + 60 * 60 * 1000;
    const items: SpaceSessionItemRecord[] = [
      {
        productId: 'P2',
        productName: '薯片',
        categoryName: '零食',
        salePrice: 30,
        profit: 10,
        quantity: 1,
        lineTotal: 30,
      },
    ];
    const result = buildSpaceSessionSettlement({
      session: makeSession(),
      checkoutAt,
      payload: {},
      items,
      renewRecords: NO_RENEW,
    });
    expect(result.selfOrderDeduction).toBe(0);
    expect(
      result.orderItems.some(
        (item) => item.productId === 'SYS_SELF_ORDER_DEDUCTION',
      ),
    ).toBe(false);
    // 68 + 30 = 98
    expect(result.totalAmount).toBe(98);
  });

  it('带规格的自助下单行：抵扣行商品名剥掉规格后缀，规格由 specNames 承载', () => {
    const checkoutAt = BASE_TIME.getTime() + 60 * 60 * 1000;
    const items: SpaceSessionItemRecord[] = [
      {
        productId: 'P1',
        // productName 带 displayName 的规格后缀
        productName: '深层清洁护理（60分钟）',
        categoryName: '护理',
        salePrice: 128,
        profit: 40,
        quantity: 1,
        lineTotal: 128,
        sourceType: 'member_self_order',
        sourceOrderNo: 'SF20240101001',
        specSignature: 'sig-60',
        specNames: ['60分钟'],
      },
    ];
    const result = buildSpaceSessionSettlement({
      session: makeSession(),
      checkoutAt,
      payload: {},
      items,
      renewRecords: NO_RENEW,
    });
    const deductionRow = result.orderItems.find(
      (item) => item.productId === 'SYS_SELF_ORDER_DEDUCTION',
    );
    // 商品名不含规格后缀，规格由 specNames 单独承载，避免与商品行的规格展示重复
    expect(deductionRow?.productName).toBe('深层清洁护理 · 自助下单抵扣');
    expect(deductionRow?.specSignature).toBe('sig-60');
    expect(deductionRow?.specNames).toEqual(['60分钟']);
  });

  it('商品名自带括号但无规格时：抵扣行不改写商品名', () => {
    const checkoutAt = BASE_TIME.getTime() + 60 * 60 * 1000;
    const items: SpaceSessionItemRecord[] = [
      {
        productId: 'P9',
        productName: '按摩（特惠）',
        categoryName: '护理',
        salePrice: 99,
        profit: 30,
        quantity: 1,
        lineTotal: 99,
        sourceType: 'member_self_order',
        sourceOrderNo: 'SF20240101002',
      },
    ];
    const result = buildSpaceSessionSettlement({
      session: makeSession(),
      checkoutAt,
      payload: {},
      items,
      renewRecords: NO_RENEW,
    });
    const deductionRow = result.orderItems.find(
      (item) => item.productId === 'SYS_SELF_ORDER_DEDUCTION',
    );
    // 无规格时不得用正则误删商品名自带的括号
    expect(deductionRow?.productName).toBe('按摩（特惠） · 自助下单抵扣');
    expect(deductionRow?.specNames).toBeUndefined();
  });
});

// ---------- countdown + unit_price 模式 ----------

describe('buildSpaceSessionSettlement — countdown + unit_price 模式', () => {
  it('unit_price 模式 → 台位费 = hourlyRate（固定）', () => {
    const checkoutAt = BASE_TIME.getTime() + 90 * 60 * 1000;
    const result = buildSpaceSessionSettlement({
      session: makeSession({
        billingMode: 'countdown' as const,
        countdownMinutes: 60,
      }),
      checkoutAt,
      payload: { timeFeeMode: 'unit_price' },
      items: NO_ITEMS,
      renewRecords: NO_RENEW,
    });
    expect(result.timeCost).toBe(68);
  });

  it('countdown + timed 模式 → 按实际时间计费', () => {
    const checkoutAt = BASE_TIME.getTime() + 90 * 60 * 1000;
    const result = buildSpaceSessionSettlement({
      session: makeSession({
        billingMode: 'countdown' as const,
        countdownMinutes: 60,
      }),
      checkoutAt,
      payload: { timeFeeMode: 'timed' },
      items: NO_ITEMS,
      renewRecords: NO_RENEW,
    });
    expect(result.timeCost).toBe(102);
  });
});

// ---------- lineTotal 字段 ----------

describe('buildSpaceSessionSettlement — lineTotal 字段', () => {
  it('商品行应有 lineTotal = salePrice × quantity', () => {
    const checkoutAt = BASE_TIME.getTime() + 60 * 60 * 1000;
    const items: SpaceSessionItemRecord[] = [
      {
        productId: 'P1',
        productName: '可乐',
        categoryName: '饮品',
        salePrice: 10,
        profit: 5,
        quantity: 3,
        lineTotal: 30,
      },
    ];
    const result = buildSpaceSessionSettlement({
      session: makeSession(),
      checkoutAt,
      payload: {},
      items,
      renewRecords: NO_RENEW,
    });
    const timeItem = result.orderItems.find(
      (i) => i.productId === 'SYS_TIME_BILLING',
    );
    expect(timeItem?.lineTotal).toBe(68);
    const productItem = result.orderItems.find((i) => i.productId === 'P1');
    expect(productItem?.lineTotal).toBe(30);
  });
});

// ---------- Money.multiplyCeilToCent ----------

describe('Money.multiplyCeilToCent', () => {
  it('1.1333... 小时 × 6800分 = 向上取整到分', () => {
    const hourlyRate = Money.fromDbCents(6800); // 68元
    const result = hourlyRate.multiplyCeilToCent(1 / 60); // 1分钟
    // 6800 * (1/60) = 113.333... → ceil → 114 分 = 1.14 元
    expect(result.toOutputYuan()).toBe(1.14);
  });

  it('1.5 小时 × 6800分 = 10200分 = 102元', () => {
    const hourlyRate = Money.fromDbCents(6800);
    const result = hourlyRate.multiplyCeilToCent(1.5);
    expect(result.toOutputYuan()).toBe(102);
  });
});

// ---------- Money.calcWholeUnitsFloor ----------

describe('Money.calcWholeUnitsFloor', () => {
  it('30元 / 68元每时 × 60分钟 = 26.47... → 向下取整 26', () => {
    const amount = Money.fromInputYuan(30);
    const hourlyRate = Money.fromDbCents(6800);
    expect(amount.calcWholeUnitsFloor(hourlyRate, 60)).toBe(26);
  });

  it('68元 / 68元每时 × 60分钟 = 60', () => {
    const amount = Money.fromInputYuan(68);
    const hourlyRate = Money.fromDbCents(6800);
    expect(amount.calcWholeUnitsFloor(hourlyRate, 60)).toBe(60);
  });

  it('金额不足1分钟 → 0', () => {
    const amount = Money.fromInputYuan(0.5);
    const hourlyRate = Money.fromDbCents(6800);
    expect(amount.calcWholeUnitsFloor(hourlyRate, 60)).toBe(0);
  });

  it('单价为0 → 0', () => {
    const amount = Money.fromInputYuan(30);
    const hourlyRate = Money.zero();
    expect(amount.calcWholeUnitsFloor(hourlyRate, 60)).toBe(0);
  });
});

// ---------- BUG-1 回归：团购续费两池独立，不重复抵扣 ----------

describe('BUG-1 回归：团购续费两池独立', () => {
  it('Flow A: 开台无预付 + 团购续费 → 仅 renewDeduction，无 prepaidDeduction', () => {
    // 场景：开台无预付，团购续费 amount=80, voucherFaceAmount=100
    // 修复后 session.prepaid* 保持 null，结算只产生 renewDeduction
    const checkoutAt = BASE_TIME.getTime() + 60 * 60 * 1000; // 1小时
    const renewRecords: SpaceSessionRenewRecord[] = [
      {
        id: 'rn_1',
        amount: 80,
        addedMinutes: 88,
        paymentMethod: 'groupon_voucher' as const,
        voucherFaceAmount: 100,
        grouponCode: 'MT001',
        grouponPlatform: '美团',
        renewedAt: Date.now(),
      },
    ];
    const result = buildSpaceSessionSettlement({
      session: makeSession({
        // 开台无预付 — 所有 prepaid* 为 null
        prepaidAmount: null,
        prepaidVoucherFaceAmount: null,
      }),
      checkoutAt,
      payload: {},
      items: NO_ITEMS,
      renewRecords,
    });
    // 台位费 68元/时 × 1小时 = 68
    expect(result.timeCost).toBe(68);
    // renewDeduction = max(80, 100) = 100
    expect(result.renewDeduction).toBe(100);
    // prepaidDeduction = max(0, 0) = 0（无预付，不重复抵扣）
    expect(result.prepaidDeduction).toBe(0);
    // totalAmount = 68 - 100 - 0 = -32
    expect(result.totalAmount).toBe(-32);
  });

  it('Flow B: 开台团购预付 + 团购续费 → 两池独立计算，不互相覆盖', () => {
    // 场景：开台预付 voucherFaceAmount=200，团购续费 voucherFaceAmount=100
    // 修复后 session.prepaidVoucherFaceAmount=200 不被续费覆盖
    const checkoutAt = BASE_TIME.getTime() + 60 * 60 * 1000;
    const renewRecords: SpaceSessionRenewRecord[] = [
      {
        id: 'rn_1',
        amount: 80,
        addedMinutes: 88,
        paymentMethod: 'groupon_voucher' as const,
        voucherFaceAmount: 100,
        grouponCode: 'MT002',
        grouponPlatform: '美团',
        renewedAt: Date.now(),
      },
    ];
    const result = buildSpaceSessionSettlement({
      session: makeSession({
        // 开台预付团购券面 200元 = 20000分
        prepaidAmount: 16000, // 实付 160元
        prepaidVoucherFaceAmount: 20000, // 券面 200元
      }),
      checkoutAt,
      payload: {},
      items: NO_ITEMS,
      renewRecords,
    });
    // 台位费 68元
    expect(result.timeCost).toBe(68);
    // renewDeduction = max(80, 100) = 100
    expect(result.renewDeduction).toBe(100);
    // prepaidDeduction = max(160, 200) = 200（开台预付不被覆盖）
    expect(result.prepaidDeduction).toBe(200);
    // totalAmount = 68 - 100 - 200 = -232
    expect(result.totalAmount).toBe(-232);
  });

  it('多次团购续费 → renewDeduction 累加所有续费记录', () => {
    const checkoutAt = BASE_TIME.getTime() + 60 * 60 * 1000;
    const renewRecords: SpaceSessionRenewRecord[] = [
      {
        id: 'rn_1',
        amount: 80,
        addedMinutes: 88,
        paymentMethod: 'groupon_voucher' as const,
        voucherFaceAmount: 100,
        renewedAt: Date.now(),
      },
      {
        id: 'rn_2',
        amount: 50,
        addedMinutes: 44,
        paymentMethod: 'cash' as const,
        renewedAt: Date.now(),
      },
    ];
    const result = buildSpaceSessionSettlement({
      session: makeSession(),
      checkoutAt,
      payload: {},
      items: NO_ITEMS,
      renewRecords,
    });
    // renewDeduction = max(80,100) + 50 = 150
    expect(result.renewDeduction).toBe(150);
    expect(result.prepaidDeduction).toBe(0);
    // totalAmount = 68 - 150 = -82
    expect(result.totalAmount).toBe(-82);
  });
});
