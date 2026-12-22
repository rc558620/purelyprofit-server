// 空间套餐购券辅助回归：版本快照读取、限购、成本口径、订单冻结行构造与套餐类型派生。
import {
  assertSpacePackagePurchaseQuantity,
  buildSpacePackageOrderLineCreates,
  buildSpacePackageOrderTypeCreates,
  loadCurrentVoucherSpacePackageSnapshot,
  resolveFrozenSpacePackageOriginalAmountFen,
  resolveSpacePackageCostFen,
  resolveVoucherOrderPackageKind,
  type ClubVoucherSpacePackageSnapshot,
} from './club-voucher-order-space-package.helper';
import {
  buildSpacePackageFeeDescription,
  resolveSpacePackageMaxPurchaseQuantity,
} from '../shared/club-space-package.utils';
import { collectSpacePackageGoodsRequirements } from '../../purely-profit/operations/spaces/space-session-package.shared';

const buildSnapshot = (
  overrides: Partial<ClubVoucherSpacePackageSnapshot> = {},
): ClubVoucherSpacePackageSnapshot => ({
  versionId: 5,
  version: 2,
  usage: 'space',
  packageName: '欢聚套餐',
  rightsDescription: '仅限小包/中包',
  personCount: 4,
  validDays: 30,
  originalAmountFen: 50000,
  spacePolicy: 'waived',
  includedMinutes: null,
  hourlyRateFen: null,
  referenceSpacePriceFen: 10000,
  usageNotes: '整券一次核销',
  applicableSpaceTypes: [{ spaceTypeId: 3, spaceTypeNameSnapshot: '小包' }],
  lines: [
    {
      kind: 'goods',
      productId: 12,
      productName: '嘉士伯',
      unit: '瓶',
      categoryName: '啤酒',
      imageUrl: null,
      specSignature: '',
      basePriceFen: 1000,
      specExtraAmountFen: 0,
      specs: [],
      quantityPerPack: 20,
      unitPriceFen: 1200,
      unitCostFen: 600,
      serviceMinutes: null,
      commissionServiceId: null,
      commissionServiceName: null,
      lineAmountFen: 24000,
      sortOrder: 0,
    },
    {
      kind: 'service',
      productId: null,
      productName: '推拿',
      unit: '次',
      categoryName: null,
      imageUrl: null,
      specSignature: '',
      basePriceFen: 1000,
      specExtraAmountFen: 0,
      specs: [],
      quantityPerPack: 1,
      unitPriceFen: 6000,
      unitCostFen: null,
      serviceMinutes: 40,
      commissionServiceId: 7,
      commissionServiceName: '推拿提成',
      lineAmountFen: 6000,
      sortOrder: 1,
    },
  ],
  ...overrides,
});

describe('club-voucher-order-space-package.helper', () => {
  it('版本号无效直接返回 null 且不查库', async () => {
    const findFirst = jest.fn();
    const prisma = { marketingProductPackageVersion: { findFirst } };

    await expect(
      loadCurrentVoucherSpacePackageSnapshot(prisma as never, 21, 0),
    ).resolves.toBeNull();
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('读取空间套餐版本快照并映射空间规则/明细/适用类型', async () => {
    const findFirst = jest.fn().mockResolvedValue({
      id: 5,
      version: 2,
      packageName: '欢聚套餐',
      rightsDescription: '仅限小包/中包',
      personCount: 4,
      validDays: null,
      originalAmountFen: 50000,
      spacePolicy: 'included_minutes',
      spaceIncludedMinutes: 180,
      spaceHourlyRateFen: 6000,
      spaceReferencePriceFen: null,
      spaceUsageNotes: '含 180 分钟',
      spaceLines: [
        {
          kind: 'goods',
          productId: 12,
          productNameSnapshot: '嘉士伯',
          unitSnapshot: '瓶',
          categoryNameSnapshot: '啤酒',
          imageUrlSnapshot: null,
          quantityPerPack: 20,
          unitPriceFen: 1200,
          unitCostFen: 600,
          serviceMinutes: null,
          commissionServiceId: null,
          commissionServiceNameSnapshot: null,
          lineAmountFen: 24000,
          sortOrder: 0,
        },
      ],
      spaceTypes: [{ spaceTypeId: 3, spaceTypeNameSnapshot: '小包' }],
    });
    const prisma = { marketingProductPackageVersion: { findFirst } };

    const snapshot = await loadCurrentVoucherSpacePackageSnapshot(
      prisma as never,
      21,
      2,
    );

    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { productId: 21, version: 2, usage: 'space' },
      }),
    );
    expect(snapshot).toMatchObject({
      versionId: 5,
      version: 2,
      usage: 'space',
      validDays: 7,
      spacePolicy: 'included_minutes',
      includedMinutes: 180,
      hourlyRateFen: 6000,
      referenceSpacePriceFen: 0,
      lines: [
        {
          kind: 'goods',
          productName: '嘉士伯',
          quantityPerPack: 20,
          unitPriceFen: 1200,
          unitCostFen: 600,
          lineAmountFen: 24000,
        },
      ],
      applicableSpaceTypes: [{ spaceTypeId: 3, spaceTypeNameSnapshot: '小包' }],
    });
  });

  it('版本缺失、规则非法或明细为空返回 null（调用方报错不静默降级）', async () => {
    const findFirst = jest
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        id: 5,
        version: 1,
        packageName: '套餐',
        spacePolicy: 'unknown',
        spaceLines: [],
        spaceTypes: [],
      });
    const prisma = { marketingProductPackageVersion: { findFirst } };

    await expect(
      loadCurrentVoucherSpacePackageSnapshot(prisma as never, 21, 1),
    ).resolves.toBeNull();
    await expect(
      loadCurrentVoucherSpacePackageSnapshot(prisma as never, 21, 1),
    ).resolves.toBeNull();
  });

  it('免空间费/含时规则每单限购 1 份', () => {
    const waived = buildSnapshot({ spacePolicy: 'waived' });
    const included = buildSnapshot({
      spacePolicy: 'included_minutes',
      includedMinutes: 180,
      hourlyRateFen: 6000,
    });
    const noFee = buildSnapshot({ spacePolicy: 'no_fee' });

    expect(() => assertSpacePackagePurchaseQuantity(waived, 2)).toThrow(
      '该空间套餐每单限购 1 份，整券一次核销',
    );
    expect(() => assertSpacePackagePurchaseQuantity(included, 2)).toThrow(
      '该空间套餐每单限购 1 份，整券一次核销',
    );
    expect(() => assertSpacePackagePurchaseQuantity(noFee, 2)).not.toThrow();
    expect(() => assertSpacePackagePurchaseQuantity(noFee, 0)).toThrow(
      '购买份数必须是大于 0 的整数',
    );
  });

  it('展开总量（单份数量 × 购买份数）不得超过 999 上限', () => {
    const snapshot = buildSnapshot({
      spacePolicy: 'no_fee',
      lines: [
        {
          ...buildSnapshot().lines[0],
          quantityPerPack: 500,
        },
      ],
    });

    expect(() => assertSpacePackagePurchaseQuantity(snapshot, 2)).toThrow(
      '套餐内「嘉士伯」购买展开总量不能超过 999，请减少购买份数',
    );
    expect(() => assertSpacePackagePurchaseQuantity(snapshot, 1)).not.toThrow();
  });

  it('每份参考原价还原：按单份数量汇总并叠加空间参考原价', () => {
    expect(
      resolveFrozenSpacePackageOriginalAmountFen(
        [{ unitPriceFen: 2400, quantityPerPack: 2 }],
        1000,
      ),
    ).toBe(5800);
  });

  it('成本口径：明确整份成本优先，否则按实物行单位成本汇总并乘购买份数', () => {
    const snapshot = buildSnapshot();
    expect(
      resolveSpacePackageCostFen({
        snapshot,
        purchaseQuantity: 2,
        explicitPackCostFen: 1000,
      }),
    ).toBe(2000);
    expect(
      resolveSpacePackageCostFen({
        snapshot,
        purchaseQuantity: 2,
        explicitPackCostFen: null,
      }),
    ).toBe(24000);
  });

  it('成本口径：实物行缺失成本返回 null，纯服务未配置成本按 0', () => {
    const missingCost = buildSnapshot();
    missingCost.lines[0].unitCostFen = null;
    expect(
      resolveSpacePackageCostFen({
        snapshot: missingCost,
        purchaseQuantity: 1,
        explicitPackCostFen: null,
      }),
    ).toBeNull();

    const serviceOnly = buildSnapshot({
      lines: [buildSnapshot().lines[1]],
    });
    expect(
      resolveSpacePackageCostFen({
        snapshot: serviceOnly,
        purchaseQuantity: 2,
        explicitPackCostFen: null,
      }),
    ).toBe(0);
  });

  it('订单冻结行：单份数量 × 购买份数 = 展开总量，行原价按展开总量计算', () => {
    const creates = buildSpacePackageOrderLineCreates(buildSnapshot(), 3);

    expect(creates).toEqual([
      expect.objectContaining({
        kind: 'goods',
        productId: 12,
        productNameSnapshot: '嘉士伯',
        quantityPerPack: 20,
        purchaseQuantity: 3,
        totalQuantity: 60,
        unitOriginalPriceFen: 1200,
        unitCostFen: 600,
        lineOriginalAmountFen: 72000,
      }),
      expect.objectContaining({
        kind: 'service',
        productId: null,
        productNameSnapshot: '推拿',
        quantityPerPack: 1,
        purchaseQuantity: 3,
        totalQuantity: 3,
        unitOriginalPriceFen: 6000,
        unitCostFen: null,
        lineOriginalAmountFen: 18000,
        serviceMinutes: 40,
        commissionServiceId: 7,
        commissionServiceNameSnapshot: '推拿提成',
      }),
    ]);
  });

  it('同商品不同规格分行冻结：每份参考价含规格加价，买 2 份按共享库存聚合 6 件且不重扣', () => {
    const snapshot = buildSnapshot({
      lines: [
        {
          kind: 'goods',
          productId: 12,
          productName: '精酿啤酒',
          unit: '瓶',
          categoryName: '酒水',
          imageUrl: null,
          specSignature: '101',
          basePriceFen: 1000,
          specExtraAmountFen: 0,
          specs: [
            {
              specOptionId: 101,
              specGroupNameSnapshot: '份量',
              specOptionNameSnapshot: '小份',
              extraPriceFen: 0,
              sortOrder: 0,
            },
          ],
          quantityPerPack: 2,
          unitPriceFen: 1000,
          unitCostFen: 400,
          serviceMinutes: null,
          commissionServiceId: null,
          commissionServiceName: null,
          lineAmountFen: 2000,
          sortOrder: 0,
        },
        {
          kind: 'goods',
          productId: 12,
          productName: '精酿啤酒',
          unit: '瓶',
          categoryName: '酒水',
          imageUrl: null,
          specSignature: '102',
          basePriceFen: 1000,
          specExtraAmountFen: 300,
          specs: [
            {
              specOptionId: 102,
              specGroupNameSnapshot: '份量',
              specOptionNameSnapshot: '大份',
              extraPriceFen: 300,
              sortOrder: 0,
            },
          ],
          quantityPerPack: 1,
          unitPriceFen: 1300,
          unitCostFen: 400,
          serviceMinutes: null,
          commissionServiceId: null,
          commissionServiceName: null,
          lineAmountFen: 1300,
          sortOrder: 1,
        },
      ],
    });
    const creates = buildSpacePackageOrderLineCreates(snapshot, 2);
    expect(creates).toHaveLength(2);
    expect(creates[0]).toMatchObject({
      specSignature: '101',
      basePriceFen: 1000,
      specExtraAmountFen: 0,
      unitOriginalPriceFen: 1000,
      quantityPerPack: 2,
      purchaseQuantity: 2,
      totalQuantity: 4,
      lineOriginalAmountFen: 4000,
      specs: {
        create: [
          expect.objectContaining({
            specOptionId: 101,
            specOptionNameSnapshot: '小份',
            extraPriceFen: 0,
          }),
        ],
      },
    });
    expect(creates[1]).toMatchObject({
      specSignature: '102',
      basePriceFen: 1000,
      specExtraAmountFen: 300,
      unitOriginalPriceFen: 1300,
      quantityPerPack: 1,
      purchaseQuantity: 2,
      totalQuantity: 2,
      lineOriginalAmountFen: 2600,
      specs: {
        create: [
          expect.objectContaining({
            specOptionId: 102,
            specOptionNameSnapshot: '大份',
            extraPriceFen: 300,
          }),
        ],
      },
    });
    const requirements = collectSpacePackageGoodsRequirements(
      creates.map((line, index) => ({
        id: index + 1,
        kind: line.kind ?? 'goods',
        productId: line.productId ?? null,
        productNameSnapshot: line.productNameSnapshot ?? '',
        unitSnapshot: line.unitSnapshot ?? null,
        categoryNameSnapshot: line.categoryNameSnapshot ?? null,
        imageUrlSnapshot: line.imageUrlSnapshot ?? null,
        quantityPerPack: line.quantityPerPack ?? 1,
        purchaseQuantity: line.purchaseQuantity ?? 1,
        totalQuantity: line.totalQuantity ?? 1,
        unitOriginalPriceFen: line.unitOriginalPriceFen ?? 0,
        unitCostFen: line.unitCostFen ?? null,
        lineOriginalAmountFen: line.lineOriginalAmountFen ?? 0,
        serviceMinutes: line.serviceMinutes ?? null,
        commissionServiceId: line.commissionServiceId ?? null,
        commissionServiceNameSnapshot:
          line.commissionServiceNameSnapshot ?? null,
        sortOrder: line.sortOrder ?? index,
      })),
    );
    expect(requirements).toEqual([
      { productId: 12, productName: '精酿啤酒', requiredQuantity: 6 },
    ]);
  });

  it('订单适用空间类型冻结：空数组表示本店全部', () => {
    expect(buildSpacePackageOrderTypeCreates(buildSnapshot())).toEqual([
      { spaceTypeId: 3, spaceTypeNameSnapshot: '小包', sortOrder: 0 },
    ]);
    expect(
      buildSpacePackageOrderTypeCreates(
        buildSnapshot({ applicableSpaceTypes: [] }),
      ),
    ).toEqual([]);
  });

  it('套餐类型派生：普通券 / 空间套餐 / 餐饮固定套餐', () => {
    expect(
      resolveVoucherOrderPackageKind({
        usage: 'space',
        packageVersion: null,
        packageVersionId: null,
      }),
    ).toBe('none');
    expect(
      resolveVoucherOrderPackageKind({
        usage: 'space',
        packageVersion: 2,
        packageVersionId: 5,
      }),
    ).toBe('space_fixed');
    expect(
      resolveVoucherOrderPackageKind({
        usage: 'scan_ordering',
        packageVersion: 1,
      }),
    ).toBe('catering_fixed');
  });
});

describe('club-space-package.utils', () => {
  it('最大购买份数：规则限购、展开总量上限与单次上限取最小值', () => {
    expect(
      resolveSpacePackageMaxPurchaseQuantity({
        spacePolicy: 'waived',
        lines: [{ quantityPerPack: 1 }],
      }),
    ).toBe(1);
    expect(
      resolveSpacePackageMaxPurchaseQuantity({
        spacePolicy: 'no_fee',
        lines: [{ quantityPerPack: 20 }],
      }),
    ).toBe(49);
    expect(
      resolveSpacePackageMaxPurchaseQuantity({
        spacePolicy: 'separately_timed',
        lines: [{ quantityPerPack: 2 }],
      }),
    ).toBe(99);
  });

  it('空间规则展示文案按分转元输出', () => {
    expect(
      buildSpacePackageFeeDescription({
        spacePolicy: 'included_minutes',
        includedMinutes: 180,
        hourlyRateFen: 6000,
      }),
    ).toBe('本次开台含 180 分钟，超出部分按 ¥60.00/小时计费');
    expect(
      buildSpacePackageFeeDescription({
        spacePolicy: 'separately_timed',
        hourlyRateFen: 6000,
      }),
    ).toBe('空间费按 ¥60.00/小时全程计费');
    expect(buildSpacePackageFeeDescription({ spacePolicy: 'no_fee' })).toBe(
      '到店使用套餐不收取空间费',
    );
  });
});
