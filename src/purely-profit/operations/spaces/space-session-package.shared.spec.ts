// 空间套餐纯规则回归：计费锁定、冻结快照校验、凭证版本、幂等哈希、库存聚合、技师分配
import {
  buildSpacePackageOpenQuoteVersion,
  buildSpacePackageOpenRequestHash,
  collectSpacePackageGoodsRequirements,
  validateSpacePackageAssignments,
  assertSpacePackageFrozenLinesValid,
  type SpacePackageFrozenLine,
} from './space-session-package.shared';
import { resolveSpacePackagePolicyBilling } from './space-session-package-policy.shared';

const buildLine = (
  overrides: Partial<SpacePackageFrozenLine> = {},
): SpacePackageFrozenLine => ({
  id: 101,
  kind: 'goods',
  productId: 11,
  productNameSnapshot: '百威啤酒',
  unitSnapshot: '瓶',
  categoryNameSnapshot: '酒水',
  imageUrlSnapshot: null,
  quantityPerPack: 20,
  purchaseQuantity: 1,
  totalQuantity: 20,
  unitOriginalPriceFen: 1000,
  unitCostFen: 800,
  lineOriginalAmountFen: 20_000,
  serviceMinutes: null,
  commissionServiceId: null,
  commissionServiceNameSnapshot: null,
  sortOrder: 0,
  ...overrides,
});

describe('resolveSpacePackagePolicyBilling', () => {
  it('no_fee/waived 锁定 items 且无费率字段', () => {
    for (const policy of ['no_fee', 'waived'] as const) {
      const result = resolveSpacePackagePolicyBilling({
        spacePolicy: policy,
        spaceIncludedMinutes: null,
        spaceHourlyRateFen: null,
      });
      expect(result).toEqual({
        policy,
        billing: {
          billingMode: 'items',
          hourlyRateFen: null,
          packageIncludedMinutes: null,
          countdownMinutes: null,
          countdownPriceFen: null,
          autoCheckout: false,
        },
      });
    }
  });

  it('included_minutes 锁定 mixed + 包含分钟与超时费率', () => {
    expect(
      resolveSpacePackagePolicyBilling({
        spacePolicy: 'included_minutes',
        spaceIncludedMinutes: 180,
        spaceHourlyRateFen: 6000,
      }),
    ).toEqual({
      policy: 'included_minutes',
      billing: {
        billingMode: 'mixed',
        hourlyRateFen: 6000,
        packageIncludedMinutes: 180,
        countdownMinutes: null,
        countdownPriceFen: null,
        autoCheckout: false,
      },
    });
  });

  it('separately_timed 锁定 mixed 且包含分钟为 0', () => {
    expect(
      resolveSpacePackagePolicyBilling({
        spacePolicy: 'separately_timed',
        spaceIncludedMinutes: null,
        spaceHourlyRateFen: 6000,
      }).billing,
    ).toEqual({
      billingMode: 'mixed',
      hourlyRateFen: 6000,
      packageIncludedMinutes: 0,
      countdownMinutes: null,
      countdownPriceFen: null,
      autoCheckout: false,
    });
  });

  it('含时缺分钟/费率或规则非法时拒绝（不静默降级普通券）', () => {
    expect(() =>
      resolveSpacePackagePolicyBilling({
        spacePolicy: 'included_minutes',
        spaceIncludedMinutes: 0,
        spaceHourlyRateFen: 6000,
      }),
    ).toThrow('套餐内容信息缺失或异常，请联系门店处理');
    expect(() =>
      resolveSpacePackagePolicyBilling({
        spacePolicy: 'separately_timed',
        spaceHourlyRateFen: null,
      }),
    ).toThrow();
    expect(() =>
      resolveSpacePackagePolicyBilling({ spacePolicy: 'unknown_policy' }),
    ).toThrow();
  });
});

describe('assertSpacePackageFrozenLinesValid', () => {
  it('空明细与非自洽金额/数量直接拒绝', () => {
    expect(() => assertSpacePackageFrozenLinesValid([])).toThrow();
    expect(() =>
      assertSpacePackageFrozenLinesValid([
        buildLine({ totalQuantity: 19, lineOriginalAmountFen: 19_000 }),
      ]),
    ).toThrow();
    expect(() =>
      assertSpacePackageFrozenLinesValid([
        buildLine({ kind: 'service', productId: 11 }),
      ]),
    ).toThrow();
  });

  it('合法商品行与服务行通过', () => {
    expect(() =>
      assertSpacePackageFrozenLinesValid([
        buildLine(),
        buildLine({
          id: 102,
          kind: 'service',
          productId: null,
          productNameSnapshot: '推拿',
          unitSnapshot: '次',
          quantityPerPack: 1,
          totalQuantity: 1,
          unitOriginalPriceFen: 12_000,
          unitCostFen: null,
          lineOriginalAmountFen: 12_000,
          serviceMinutes: 40,
        }),
      ]),
    ).not.toThrow();
  });
});

describe('buildSpacePackageOpenQuoteVersion', () => {
  it('绑定门店/券单/版本/目标空间且确定性输出', () => {
    const base = {
      storeId: 18,
      voucherOrderId: 123,
      packageVersionId: 9,
      packageVersion: 2,
      spaceId: 7,
    };
    const version = buildSpacePackageOpenQuoteVersion(base);
    expect(version).toBe(buildSpacePackageOpenQuoteVersion({ ...base }));
    expect(version.startsWith('spq1_')).toBe(true);
    expect(version).not.toBe(
      buildSpacePackageOpenQuoteVersion({ ...base, spaceId: 8 }),
    );
    expect(version).not.toBe(
      buildSpacePackageOpenQuoteVersion({ ...base, packageVersionId: 10 }),
    );
  });
});

describe('buildSpacePackageOpenRequestHash', () => {
  const base = {
    spaceId: 7,
    idempotencyKey: 'open-key-1',
    voucherOrderId: 123,
    openQuoteVersion: 'spq1_abc',
    billingMode: 'items',
    guestCount: 2,
    packageServiceAssignments: [
      { lineId: 102, technicianId: 8, times: 1 },
      { lineId: 101, technicianId: 7, times: 1 },
    ],
  };

  it('同参（含分配顺序不同）哈希稳定一致', () => {
    const reordered = {
      ...base,
      packageServiceAssignments: [...base.packageServiceAssignments].reverse(),
    };
    expect(buildSpacePackageOpenRequestHash(base)).toBe(
      buildSpacePackageOpenRequestHash(reordered),
    );
  });

  it('改空间/人数/凭证/分配后哈希变化（同键异参必须拒绝）', () => {
    const hash = buildSpacePackageOpenRequestHash(base);
    expect(
      buildSpacePackageOpenRequestHash({ ...base, guestCount: 3 }),
    ).not.toBe(hash);
    expect(
      buildSpacePackageOpenRequestHash({
        ...base,
        openQuoteVersion: 'spq1_other',
      }),
    ).not.toBe(hash);
    expect(
      buildSpacePackageOpenRequestHash({
        ...base,
        packageServiceAssignments: [{ lineId: 102, technicianId: 8, times: 2 }],
      }),
    ).not.toBe(hash);
  });
});

describe('collectSpacePackageGoodsRequirements', () => {
  it('同商品多行合并、按 productId 升序并忽略服务行', () => {
    const requirements = collectSpacePackageGoodsRequirements([
      buildLine({
        id: 101,
        productId: 22,
        quantityPerPack: 2,
        totalQuantity: 2,
        lineOriginalAmountFen: 2000,
      }),
      buildLine({
        id: 102,
        kind: 'service',
        productId: null,
        quantityPerPack: 1,
        totalQuantity: 1,
      }),
      buildLine({
        id: 103,
        productId: 11,
        quantityPerPack: 3,
        totalQuantity: 3,
        lineOriginalAmountFen: 3000,
      }),
      buildLine({
        id: 104,
        productId: 22,
        quantityPerPack: 4,
        purchaseQuantity: 2,
        totalQuantity: 8,
        lineOriginalAmountFen: 8000,
      }),
    ]);
    expect(requirements).toEqual([
      { productId: 11, productName: '百威啤酒', requiredQuantity: 3 },
      { productId: 22, productName: '百威啤酒', requiredQuantity: 10 },
    ]);
  });
});

describe('validateSpacePackageAssignments', () => {
  const serviceLine = buildLine({
    id: 201,
    kind: 'service',
    productId: null,
    productNameSnapshot: '推拿',
    quantityPerPack: 1,
    purchaseQuantity: 2,
    totalQuantity: 2,
    lineOriginalAmountFen: 20_000,
    unitOriginalPriceFen: 10_000,
    serviceMinutes: 40,
  });

  it('同一服务项目多人分配合计不得超过购买次数，按行/技师稳定排序', () => {
    const groups = validateSpacePackageAssignments(
      [serviceLine],
      [
        { lineId: 201, technicianId: 9, times: 1 },
        { lineId: 201, technicianId: 8, times: 1 },
      ],
    );
    expect(groups).toEqual([
      {
        lineId: 201,
        assignments: [
          { technicianId: 8, times: 1 },
          { technicianId: 9, times: 1 },
        ],
      },
    ]);
  });

  it('合计超次、重复技师、非服务行/次数非法全部拒绝', () => {
    expect(() =>
      validateSpacePackageAssignments(
        [serviceLine],
        [
          { lineId: 201, technicianId: 8, times: 2 },
          { lineId: 201, technicianId: 9, times: 1 },
        ],
      ),
    ).toThrow('超过购买次数');
    expect(() =>
      validateSpacePackageAssignments(
        [serviceLine],
        [
          { lineId: 201, technicianId: 8, times: 1 },
          { lineId: 201, technicianId: 8, times: 1 },
        ],
      ),
    ).toThrow('同一服务人员不能重复分配');
    expect(() =>
      validateSpacePackageAssignments(
        [serviceLine],
        [{ lineId: 101, technicianId: 8, times: 1 }],
      ),
    ).toThrow('套餐服务项目不存在');
    expect(() =>
      validateSpacePackageAssignments(
        [serviceLine],
        [{ lineId: 201, technicianId: 8, times: 0 }],
      ),
    ).toThrow('次数必须是大于 0 的整数');
  });

  it('不传分配返回空数组（允许无技师履约，不自动计提）', () => {
    expect(validateSpacePackageAssignments([serviceLine], undefined)).toEqual(
      [],
    );
  });
});
