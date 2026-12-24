// 空间套餐购券前可履约性预检：商品启停/删除/库存、适用空间类型与可用空间。
import {
  assertSpacePackageFeasibleForOrder,
  collectSpacePackageFeasibilityIssues,
} from './club-voucher-order-space-package-feasibility.helper';
import type { ClubVoucherSpacePackageSnapshot } from './club-voucher-order-space-package.helper';

const STORE_ID = 11;

const buildSnapshot = (
  overrides: Partial<ClubVoucherSpacePackageSnapshot> = {},
): ClubVoucherSpacePackageSnapshot => ({
  versionId: 5,
  version: 2,
  usage: 'space',
  packageName: '欢聚套餐',
  rightsDescription: null,
  personCount: 4,
  validDays: 30,
  originalAmountFen: 50000,
  spacePolicy: 'no_fee',
  includedMinutes: null,
  hourlyRateFen: null,
  referenceSpacePriceFen: 0,
  usageNotes: null,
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
      quantityPerPack: 2,
      unitPriceFen: 1200,
      unitCostFen: 600,
      serviceMinutes: null,
      commissionServiceId: null,
      commissionServiceName: null,
      lineAmountFen: 2400,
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
      commissionServiceId: null,
      commissionServiceName: null,
      lineAmountFen: 6000,
      sortOrder: 1,
    },
  ],
  ...overrides,
});

const buildGoodsProduct = (overrides: Record<string, unknown> = {}) => ({
  id: 12,
  storeId: STORE_ID,
  name: '嘉士伯',
  stock: 100,
  isActive: true,
  deletedAt: null,
  ...overrides,
});

const buildDb = (overrides: Record<string, unknown> = {}) => ({
  product: { findMany: jest.fn().mockResolvedValue([buildGoodsProduct()]) },
  spaceType: {
    findMany: jest.fn().mockResolvedValue([{ id: 3, storeId: STORE_ID }]),
  },
  space: { findMany: jest.fn().mockResolvedValue([{ id: 1, typeId: 3 }]) },
  ...overrides,
});

describe('club-voucher-order-space-package-feasibility.helper', () => {
  it('当前可履约时返回空问题列表且断言通过', async () => {
    const db = buildDb();

    await expect(
      collectSpacePackageFeasibilityIssues(
        db as never,
        STORE_ID,
        buildSnapshot(),
        2,
      ),
    ).resolves.toEqual([]);
    await expect(
      assertSpacePackageFeasibleForOrder(
        db as never,
        STORE_ID,
        buildSnapshot(),
        2,
      ),
    ).resolves.toBeUndefined();
  });

  it('实物商品库存按购买总量预检：购买 3 份 × 每份 2 件 = 6 件', async () => {
    const db = buildDb({
      product: {
        findMany: jest
          .fn()
          .mockResolvedValue([buildGoodsProduct({ stock: 5 })]),
      },
    });

    const issues = await collectSpacePackageFeasibilityIssues(
      db as never,
      STORE_ID,
      buildSnapshot(),
      3,
    );

    expect(issues).toEqual([
      expect.objectContaining({
        kind: 'goods_stock_shortage',
        productId: 12,
        requiredQuantity: 6,
        availableStock: 5,
      }),
    ]);
    await expect(
      assertSpacePackageFeasibleForOrder(
        db as never,
        STORE_ID,
        buildSnapshot(),
        3,
      ),
    ).rejects.toMatchObject({
      response: expect.objectContaining({
        code: 'CLUB_VOUCHER_RULE_STOCK_NOT_ENOUGH',
      }),
    });
  });

  it('商品停用/删除/不属于当前门店均视为不可履约', async () => {
    const inactive = buildDb({
      product: {
        findMany: jest
          .fn()
          .mockResolvedValue([buildGoodsProduct({ isActive: false })]),
      },
    });
    const deleted = buildDb({
      product: {
        findMany: jest
          .fn()
          .mockResolvedValue([buildGoodsProduct({ deletedAt: new Date() })]),
      },
    });
    const otherStore = buildDb({
      product: {
        findMany: jest
          .fn()
          .mockResolvedValue([buildGoodsProduct({ storeId: 99 })]),
      },
    });

    const inactiveIssues = await collectSpacePackageFeasibilityIssues(
      inactive as never,
      STORE_ID,
      buildSnapshot(),
      1,
    );
    expect(inactiveIssues[0]).toMatchObject({ kind: 'goods_inactive' });
    await expect(
      assertSpacePackageFeasibleForOrder(
        inactive as never,
        STORE_ID,
        buildSnapshot(),
        1,
      ),
    ).rejects.toMatchObject({
      response: expect.objectContaining({
        code: 'CLUB_VOUCHER_RULE_PACKAGE_NOT_FEASIBLE',
      }),
    });

    await expect(
      collectSpacePackageFeasibilityIssues(
        deleted as never,
        STORE_ID,
        buildSnapshot(),
        1,
      ),
    ).resolves.toEqual([
      expect.objectContaining({ kind: 'goods_unavailable' }),
    ]);
    await expect(
      collectSpacePackageFeasibilityIssues(
        otherStore as never,
        STORE_ID,
        buildSnapshot(),
        1,
      ),
    ).resolves.toEqual([
      expect.objectContaining({ kind: 'goods_unavailable' }),
    ]);
  });

  it('购券预检按可用库存口径：扣除客存冻结量与扫码点餐预留量', async () => {
    const db = buildDb({
      product: {
        findMany: jest
          .fn()
          .mockResolvedValue([buildGoodsProduct({ stock: 30 })]),
      },
      custodyOrder: {
        groupBy: jest
          .fn()
          .mockResolvedValue([{ productId: 12, _sum: { remainingQty: 9 } }]),
      },
      scanOrderingMenuProduct: {
        findMany: jest
          .fn()
          .mockResolvedValue([{ productId: 12, reservedQuantity: 2 }]),
      },
    });

    const issues = await collectSpacePackageFeasibilityIssues(
      db as never,
      STORE_ID,
      buildSnapshot(),
      10,
    );

    expect(issues).toEqual([
      expect.objectContaining({
        kind: 'goods_stock_shortage',
        productId: 12,
        requiredQuantity: 20,
        availableStock: 19,
      }),
    ]);
  });

  it('冻结规格对应选项已停用时，新购券预检拦截', async () => {
    const goodsLine = {
      kind: 'goods' as const,
      productId: 12,
      productName: '嘉士伯',
      unit: '瓶',
      categoryName: '啤酒',
      imageUrl: null,
      specSignature: '102',
      basePriceFen: 1000,
      specExtraAmountFen: 200,
      specs: [
        {
          specOptionId: 102,
          specGroupNameSnapshot: '份量',
          specOptionNameSnapshot: '大份',
          extraPriceFen: 200,
          sortOrder: 0,
        },
      ],
      quantityPerPack: 2,
      unitPriceFen: 1200,
      unitCostFen: 600,
      serviceMinutes: null,
      commissionServiceId: null,
      commissionServiceName: null,
      lineAmountFen: 2400,
      sortOrder: 0,
    };
    const snapshot = buildSnapshot({ lines: [goodsLine] });
    const buildProductWithOption = (isActive: boolean) =>
      buildGoodsProduct({
        scanOrderingMenuProducts: [
          {
            specGroups: [
              {
                id: 1,
                name: '份量',
                selectionType: 'single',
                minSelections: 1,
                maxSelections: 1,
                sortOrder: 0,
                isActive: true,
                options: [
                  {
                    id: 102,
                    name: '大份',
                    extraPrice: 200,
                    isDefault: true,
                    isActive,
                    sortOrder: 0,
                  },
                ],
              },
            ],
          },
        ],
      });

    const activeDb = buildDb({
      product: {
        findMany: jest.fn().mockResolvedValue([buildProductWithOption(true)]),
      },
    });
    await expect(
      collectSpacePackageFeasibilityIssues(
        activeDb as never,
        STORE_ID,
        snapshot,
        1,
      ),
    ).resolves.toEqual([]);

    const inactiveDb = buildDb({
      product: {
        findMany: jest.fn().mockResolvedValue([buildProductWithOption(false)]),
      },
    });
    const issues = await collectSpacePackageFeasibilityIssues(
      inactiveDb as never,
      STORE_ID,
      snapshot,
      1,
    );
    expect(issues).toEqual([
      expect.objectContaining({
        kind: 'goods_spec_unavailable',
        productId: 12,
      }),
    ]);
    await expect(
      assertSpacePackageFeasibleForOrder(
        inactiveDb as never,
        STORE_ID,
        snapshot,
        1,
      ),
    ).rejects.toMatchObject({
      response: expect.objectContaining({
        code: 'CLUB_VOUCHER_RULE_PACKAGE_NOT_FEASIBLE',
      }),
    });
  });

  it('适用空间类型已失效时不能变成全部可用', async () => {
    const db = buildDb({
      spaceType: { findMany: jest.fn().mockResolvedValue([]) },
    });

    const issues = await collectSpacePackageFeasibilityIssues(
      db as never,
      STORE_ID,
      buildSnapshot(),
      1,
    );

    expect(issues[0]).toMatchObject({ kind: 'space_type_missing' });
    expect(issues[0].message).toContain('小包');
  });

  it('无可用空间（或限定类型下无空间）时拒绝购买', async () => {
    const noSpace = buildDb({
      space: { findMany: jest.fn().mockResolvedValue([]) },
    });
    const onlyOtherType = buildDb({
      space: { findMany: jest.fn().mockResolvedValue([{ id: 2, typeId: 9 }]) },
    });

    await expect(
      collectSpacePackageFeasibilityIssues(
        noSpace as never,
        STORE_ID,
        buildSnapshot(),
        1,
      ),
    ).resolves.toEqual([
      expect.objectContaining({ kind: 'space_unavailable' }),
    ]);
    await expect(
      collectSpacePackageFeasibilityIssues(
        onlyOtherType as never,
        STORE_ID,
        buildSnapshot(),
        1,
      ),
    ).resolves.toEqual([
      expect.objectContaining({ kind: 'space_unavailable' }),
    ]);
  });

  it('适用类型为空表示本店全部空间类型可用', async () => {
    const db = buildDb({
      spaceType: { findMany: jest.fn().mockResolvedValue([]) },
    });

    await expect(
      collectSpacePackageFeasibilityIssues(
        db as never,
        STORE_ID,
        buildSnapshot({ applicableSpaceTypes: [] }),
        1,
      ),
    ).resolves.toEqual([]);
    expect(db.spaceType.findMany).not.toHaveBeenCalled();
  });
});
