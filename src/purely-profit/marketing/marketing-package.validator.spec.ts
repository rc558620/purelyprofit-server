import { BadRequestException } from '@nestjs/common';
import {
  assertCateringProductFields,
  assertExpandedPackageWithinManualEntryLimits,
  normalizePackageItemInputs,
  validatePackageItemsAgainstMenu,
  type PackageMenuProductRecord,
} from './marketing-package.validator';

const buildMenuProduct = (
  overrides: Partial<PackageMenuProductRecord> = {},
): PackageMenuProductRecord => ({
  id: 101,
  storeId: 18,
  name: '招牌牛肉面',
  imageUrl: 'https://cdn.example.com/beef-noodles.jpg',
  basePrice: 2800,
  isActive: true,
  deletedAt: null,
  category: {
    id: 5,
    storeId: 18,
    name: '主食',
    isActive: true,
    deletedAt: null,
  },
  specGroups: [
    {
      id: 201,
      name: '份量',
      selectionType: 'single',
      minSelections: 1,
      maxSelections: 1,
      isActive: true,
      sortOrder: 0,
      options: [
        { id: 301, name: '标准', extraPrice: 0, isActive: true, sortOrder: 0 },
        {
          id: 302,
          name: '大份',
          extraPrice: 500,
          isActive: true,
          sortOrder: 1,
        },
      ],
    },
    {
      id: 202,
      name: '加料',
      selectionType: 'multiple',
      minSelections: 0,
      maxSelections: 2,
      isActive: true,
      sortOrder: 1,
      options: [
        {
          id: 303,
          name: '加面',
          extraPrice: 300,
          isActive: true,
          sortOrder: 0,
        },
        {
          id: 304,
          name: '加蛋',
          extraPrice: 200,
          isActive: true,
          sortOrder: 1,
        },
        {
          id: 305,
          name: '减价券',
          extraPrice: -100,
          isActive: true,
          sortOrder: 2,
        },
      ],
    },
  ],
  ...overrides,
});

describe('marketing-package.validator', () => {
  describe('normalizePackageItemInputs', () => {
    it('同菜同规格合并数量并保留最小排序值，不同规格分行', () => {
      const normalized = normalizePackageItemInputs([
        {
          menuProductId: 101,
          specOptionIds: [302, 301],
          quantity: 1,
          sortOrder: 2,
        },
        {
          menuProductId: 101,
          specOptionIds: [301, 302],
          quantity: 2,
          sortOrder: 1,
        },
        { menuProductId: 101, specOptionIds: [301], quantity: 3, sortOrder: 0 },
      ]);

      expect(normalized).toEqual([
        { menuProductId: 101, specOptionIds: [301], quantity: 3, sortOrder: 0 },
        {
          menuProductId: 101,
          specOptionIds: [301, 302],
          quantity: 3,
          sortOrder: 1,
        },
      ]);
    });

    it('合并同规格后数量超过 999 拒绝', () => {
      expect(() =>
        normalizePackageItemInputs([
          { menuProductId: 101, quantity: 600, sortOrder: 0 },
          { menuProductId: 101, quantity: 400, sortOrder: 1 },
        ]),
      ).toThrow(BadRequestException);
    });

    it('单行规格选项超过 20 个或数量越界拒绝', () => {
      expect(() =>
        normalizePackageItemInputs([
          {
            menuProductId: 101,
            specOptionIds: Array.from({ length: 21 }, (_, index) => index + 1),
            quantity: 1,
          },
        ]),
      ).toThrow(BadRequestException);
      expect(() =>
        normalizePackageItemInputs([{ menuProductId: 101, quantity: 1000 }]),
      ).toThrow(BadRequestException);
    });
  });

  describe('validatePackageItemsAgainstMenu', () => {
    it('按菜品基础价与规格加价生成快照并计算行金额（分）', () => {
      const items = normalizePackageItemInputs([
        { menuProductId: 101, specOptionIds: [303, 302], quantity: 2 },
      ]);
      const snapshots = validatePackageItemsAgainstMenu(
        18,
        [buildMenuProduct()],
        items,
      );

      expect(snapshots).toEqual([
        {
          menuProductId: 101,
          menuProductNameSnapshot: '招牌牛肉面',
          imageUrlSnapshot: 'https://cdn.example.com/beef-noodles.jpg',
          categoryNameSnapshot: '主食',
          specSignature: '302,303',
          quantity: 2,
          basePriceFen: 2800,
          specExtraAmountFen: 800,
          unitPriceFen: 3600,
          lineAmountFen: 7200,
          sortOrder: 0,
          specs: [
            {
              specOptionId: 302,
              specGroupNameSnapshot: '份量',
              specOptionNameSnapshot: '大份',
              extraPriceFen: 500,
              sortOrder: 0,
            },
            {
              specOptionId: 303,
              specGroupNameSnapshot: '加料',
              specOptionNameSnapshot: '加面',
              extraPriceFen: 300,
              sortOrder: 1,
            },
          ],
        },
      ]);
    });

    it('允许负向规格减价，但组合后单价不得为负', () => {
      const reduced = validatePackageItemsAgainstMenu(
        18,
        [buildMenuProduct()],
        normalizePackageItemInputs([
          {
            menuProductId: 101,
            specOptionIds: [301, 305],
            quantity: 1,
          },
        ]),
      );
      expect(reduced[0].specExtraAmountFen).toBe(-100);
      expect(reduced[0].unitPriceFen).toBe(2700);

      expect(() =>
        validatePackageItemsAgainstMenu(
          18,
          [buildMenuProduct({ basePrice: 50 })],
          normalizePackageItemInputs([
            { menuProductId: 101, specOptionIds: [301, 305], quantity: 1 },
          ]),
        ),
      ).toThrow('单价不能为负数');
    });

    it('拒绝不存在、已删除、跨店、分类停用或菜品下架的菜品', () => {
      const inputs = normalizePackageItemInputs([
        { menuProductId: 101, specOptionIds: [301], quantity: 1 },
      ]);
      expect(() => validatePackageItemsAgainstMenu(18, [], inputs)).toThrow(
        BadRequestException,
      );
      expect(() =>
        validatePackageItemsAgainstMenu(
          18,
          [buildMenuProduct({ storeId: 99 })],
          inputs,
        ),
      ).toThrow(BadRequestException);
      expect(() =>
        validatePackageItemsAgainstMenu(
          18,
          [buildMenuProduct({ deletedAt: new Date() })],
          inputs,
        ),
      ).toThrow(BadRequestException);
      expect(() =>
        validatePackageItemsAgainstMenu(
          18,
          [
            buildMenuProduct({
              category: {
                id: 5,
                storeId: 18,
                name: '主食',
                isActive: false,
                deletedAt: null,
              },
            }),
          ],
          inputs,
        ),
      ).toThrow('所属分类已停用');
      expect(() =>
        validatePackageItemsAgainstMenu(
          18,
          [buildMenuProduct({ isActive: false })],
          inputs,
        ),
      ).toThrow('已下架');
    });

    it('拒绝规格不属于菜品、停用、必选组缺失、单选多选越界', () => {
      const base = [buildMenuProduct()];
      const validate = (specOptionIds: number[]) =>
        validatePackageItemsAgainstMenu(
          18,
          base,
          normalizePackageItemInputs([
            { menuProductId: 101, specOptionIds, quantity: 1 },
          ]),
        );

      expect(() => validate([999])).toThrow('规格已更新或已停用');
      expect(() => validate([303])).toThrow('至少选择 1 项');
      expect(() => validate([301, 302])).toThrow('为单选');
      expect(() => validate([301, 303, 304, 305])).toThrow('最多选择 2 项');

      const inactiveOption = buildMenuProduct({
        specGroups: [
          {
            ...buildMenuProduct().specGroups[0],
            options: [
              {
                id: 301,
                name: '标准',
                extraPrice: 0,
                isActive: true,
                sortOrder: 0,
              },
              {
                id: 302,
                name: '大份',
                extraPrice: 500,
                isActive: false,
                sortOrder: 1,
              },
            ],
          },
        ],
      });
      expect(() =>
        validatePackageItemsAgainstMenu(
          18,
          [inactiveOption],
          normalizePackageItemInputs([
            { menuProductId: 101, specOptionIds: [302], quantity: 1 },
          ]),
        ),
      ).toThrow('规格已更新或已停用');
    });
  });

  describe('购买展开上限', () => {
    it('按购买份数展开后不得超过 50 行与单行数量 999', () => {
      const items = Array.from({ length: 50 }, () => ({ quantity: 1 }));
      expect(() =>
        assertExpandedPackageWithinManualEntryLimits(items, 1),
      ).not.toThrow();
      expect(() =>
        assertExpandedPackageWithinManualEntryLimits([{ quantity: 500 }], 2),
      ).toThrow('超过 999 上限');
      expect(() =>
        assertExpandedPackageWithinManualEntryLimits(
          Array.from({ length: 51 }, () => ({ quantity: 1 })),
          1,
        ),
      ).toThrow('50 行上限');
      expect(() =>
        assertExpandedPackageWithinManualEntryLimits([{ quantity: 1 }], 100),
      ).toThrow('购买份数');
    });
  });

  describe('assertCateringProductFields', () => {
    it('仅允许餐饮团购券与默认清空后的字段值', () => {
      expect(() =>
        assertCateringProductFields({
          type: 'voucher',
          billingMode: 'items',
          hourlyRate: null,
          countdownMinutes: null,
          countdownPrice: null,
          autoCheckout: false,
          durationMinutes: null,
        }),
      ).not.toThrow();
    });

    it.each([
      [{ type: 'service' }],
      [{ billingMode: 'timed' }],
      [{ hourlyRate: 40 }],
      [{ countdownMinutes: 30 }],
      [{ countdownPrice: 20 }],
      [{ autoCheckout: true }],
      [{ durationMinutes: 60 }],
    ])('拒绝餐饮非套餐字段/类型 %j', (dto) => {
      expect(() =>
        assertCateringProductFields(
          dto as Parameters<typeof assertCateringProductFields>[0],
        ),
      ).toThrow(BadRequestException);
    });
  });
});
