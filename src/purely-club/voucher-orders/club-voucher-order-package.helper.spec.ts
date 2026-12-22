// 餐饮套餐快照辅助回归：读取冻结版本、当前菜单可履约校验、按购买份数生成订单明细快照。
import {
  assertVoucherPackageFeasible,
  buildVoucherPackageOrderItemCreates,
  loadCurrentVoucherPackageSnapshot,
  type ClubVoucherPackageSnapshot,
} from './club-voucher-order-package.helper';

const buildSnapshot = (): ClubVoucherPackageSnapshot => ({
  versionId: 5,
  version: 2,
  usage: 'scan_ordering',
  packageName: '双人套餐',
  rightsDescription: '到店出示券码由店员核销',
  personCount: 2,
  validDays: 7,
  originalAmountFen: 12800,
  items: [
    {
      menuProductId: 12,
      menuProductName: '招牌牛肉面',
      imageUrl: 'https://cdn.example.com/beef-noodles.jpg',
      categoryName: '主食',
      basePriceFen: 2200,
      specExtraAmountFen: 200,
      unitPriceFen: 2400,
      quantity: 2,
      lineAmountFen: 4800,
      sortOrder: 0,
      specs: [
        {
          specOptionId: 11,
          groupName: '份量',
          name: '大份',
          extraPriceFen: 200,
          sortOrder: 0,
        },
      ],
    },
  ],
});

const buildMenuProduct = (overrides: Record<string, unknown> = {}) => ({
  id: 12,
  storeId: 11,
  name: '招牌牛肉面',
  basePrice: 2200,
  isActive: true,
  deletedAt: null,
  category: {
    id: 1,
    storeId: 11,
    name: '主食',
    isActive: true,
    deletedAt: null,
  },
  specGroups: [
    {
      id: 2,
      name: '份量',
      selectionType: 'single',
      minSelections: 1,
      maxSelections: 1,
      isActive: true,
      sortOrder: 0,
      options: [
        {
          id: 11,
          name: '大份',
          extraPrice: 200,
          isActive: true,
          sortOrder: 0,
        },
      ],
    },
  ],
  ...overrides,
});

describe('club-voucher-order-package.helper', () => {
  it('loadCurrentVoucherPackageSnapshot：版本号无效直接返回 null；有效版本冻结金额/规格并兜底有效期', async () => {
    const findFirst = jest.fn();
    const prisma = {
      marketingProductPackageVersion: { findFirst },
    };

    await expect(
      loadCurrentVoucherPackageSnapshot(prisma as never, 21, 0),
    ).resolves.toBeNull();
    expect(findFirst).not.toHaveBeenCalled();

    findFirst.mockResolvedValue({
      id: 5,
      version: 2,
      packageName: '双人套餐',
      rightsDescription: '到店出示券码由店员核销',
      personCount: 2,
      validDays: null,
      originalAmountFen: 12800,
      items: [
        {
          menuProductId: 12,
          menuProductNameSnapshot: '招牌牛肉面',
          imageUrlSnapshot: 'https://cdn.example.com/beef-noodles.jpg',
          categoryNameSnapshot: '主食',
          quantity: 2,
          basePriceFen: 2200,
          specExtraAmountFen: 200,
          unitPriceFen: 2400,
          lineAmountFen: 4800,
          sortOrder: 0,
          specs: [
            {
              specOptionId: 11,
              specGroupNameSnapshot: '份量',
              specOptionNameSnapshot: '大份',
              extraPriceFen: 200,
              sortOrder: 0,
            },
          ],
        },
      ],
    });

    const snapshot = await loadCurrentVoucherPackageSnapshot(
      prisma as never,
      21,
      2,
    );
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { productId: 21, version: 2, usage: 'scan_ordering' },
      }),
    );
    expect(snapshot).toEqual({
      versionId: 5,
      version: 2,
      usage: 'scan_ordering',
      packageName: '双人套餐',
      rightsDescription: '到店出示券码由店员核销',
      personCount: 2,
      validDays: 7,
      originalAmountFen: 12800,
      items: buildSnapshot().items,
    });
  });

  it('assertVoucherPackageFeasible：当前菜单菜品下架时拒绝并给出可操作文案', async () => {
    const prisma = {
      scanOrderingMenuProduct: {
        findMany: jest
          .fn()
          .mockResolvedValue([buildMenuProduct({ isActive: false })]),
      },
    };

    await expect(
      assertVoucherPackageFeasible(prisma as never, 11, buildSnapshot()),
    ).rejects.toThrow('菜品【招牌牛肉面】已下架，请刷新菜单后重试');
  });

  it('assertVoucherPackageFeasible：规格选项停用时拒绝', async () => {
    const prisma = {
      scanOrderingMenuProduct: {
        findMany: jest.fn().mockResolvedValue([
          buildMenuProduct({
            specGroups: [
              {
                id: 2,
                name: '份量',
                selectionType: 'single',
                minSelections: 1,
                maxSelections: 1,
                isActive: true,
                sortOrder: 0,
                options: [
                  {
                    id: 11,
                    name: '大份',
                    extraPrice: 200,
                    isActive: false,
                    sortOrder: 0,
                  },
                ],
              },
            ],
          }),
        ]),
      },
    };

    await expect(
      assertVoucherPackageFeasible(prisma as never, 11, buildSnapshot()),
    ).rejects.toThrow('规格已更新或已停用');
  });

  it('buildVoucherPackageOrderItemCreates：单份数量 × 购买份数 = 展开总量，行原价按展开总量计算', () => {
    const creates = buildVoucherPackageOrderItemCreates(buildSnapshot(), 3);

    expect(creates).toHaveLength(1);
    expect(creates[0]).toMatchObject({
      menuProductId: 12,
      menuProductNameSnapshot: '招牌牛肉面',
      imageUrlSnapshot: 'https://cdn.example.com/beef-noodles.jpg',
      categoryNameSnapshot: '主食',
      quantityPerPack: 2,
      purchaseQuantity: 3,
      totalQuantity: 6,
      basePriceFen: 2200,
      specExtraAmountFen: 200,
      unitOriginalPriceFen: 2400,
      lineOriginalAmountFen: 14400,
      sortOrder: 0,
      specs: {
        create: [
          {
            specOptionId: 11,
            specGroupNameSnapshot: '份量',
            specOptionNameSnapshot: '大份',
            extraPriceFen: 200,
            sortOrder: 0,
          },
        ],
      },
    });
  });
});
