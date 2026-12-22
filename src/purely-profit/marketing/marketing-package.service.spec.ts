import type { Prisma } from '@prisma/client';
import { MarketingPackageService } from './marketing-package.service';
import type { NormalizedPackageItemSnapshot } from './marketing-package.validator';

const snapshot: NormalizedPackageItemSnapshot = {
  menuProductId: 101,
  menuProductNameSnapshot: '招牌牛肉面',
  imageUrlSnapshot: null,
  categoryNameSnapshot: '主食',
  specSignature: '302',
  quantity: 2,
  basePriceFen: 2800,
  specExtraAmountFen: 500,
  unitPriceFen: 3300,
  lineAmountFen: 6600,
  sortOrder: 0,
  specs: [
    {
      specOptionId: 302,
      specGroupNameSnapshot: '份量',
      specOptionNameSnapshot: '大份',
      extraPriceFen: 500,
      sortOrder: 0,
    },
  ],
};

describe('MarketingPackageService', () => {
  const service = new MarketingPackageService();

  const buildMenuProduct = () => ({
    id: 101,
    storeId: 18,
    name: '招牌牛肉面',
    imageUrl: null,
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
        selectionType: 'single' as const,
        minSelections: 1,
        maxSelections: 1,
        isActive: true,
        sortOrder: 0,
        options: [
          {
            id: 302,
            name: '大份',
            extraPrice: 500,
            isActive: true,
            sortOrder: 0,
          },
        ],
      },
    ],
  });

  describe('resolveItemsForSave', () => {
    it('按当前门店、未删除范围加载菜单并返回规范快照', async () => {
      const findMany = jest.fn().mockResolvedValue([buildMenuProduct()]);
      const db = {
        scanOrderingMenuProduct: { findMany },
      } as unknown as Parameters<
        MarketingPackageService['resolveItemsForSave']
      >[0];

      const result = await service.resolveItemsForSave(db, 18, [
        { menuProductId: 101, specOptionIds: [302], quantity: 2 },
      ]);

      expect(findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: { in: [101] }, storeId: 18, deletedAt: null },
        }),
      );
      expect(result).toEqual([snapshot]);
    });

    it('菜品缺失（含跨店/删除）时拒绝且不发写入', async () => {
      const db = {
        scanOrderingMenuProduct: {
          findMany: jest.fn().mockResolvedValue([]),
        },
      } as unknown as Parameters<
        MarketingPackageService['resolveItemsForSave']
      >[0];

      await expect(
        service.resolveItemsForSave(db, 18, [
          { menuProductId: 101, specOptionIds: [302], quantity: 1 },
        ]),
      ).rejects.toThrow('不存在、已删除或不属于当前门店');
    });

    it('空套餐内容不查询菜单', async () => {
      const findMany = jest.fn();
      const db = {
        scanOrderingMenuProduct: { findMany },
      } as unknown as Parameters<
        MarketingPackageService['resolveItemsForSave']
      >[0];

      await expect(service.resolveItemsForSave(db, 18, [])).resolves.toEqual(
        [],
      );
      expect(findMany).not.toHaveBeenCalled();
    });
  });

  describe('createVersion / loadCurrentVersionItems', () => {
    it('创建不可变版本并嵌套写入明细、规格与定价依据', async () => {
      const create = jest.fn().mockResolvedValue({ id: 31 });
      const tx = {
        marketingProductPackageVersion: { create },
      } as unknown as Prisma.TransactionClient;
      const pricingBasis = service.buildPricingBasis({
        priceFen: 8800,
        originalPriceFen: 12800,
        costPriceFen: 4000,
        usage: 'scan_ordering',
        validDays: 7,
        personCount: 2,
        packageOriginalAmountFen: 6600,
      });

      const result = await service.createVersion(tx, {
        productId: 7,
        version: 1,
        usage: 'scan_ordering',
        packageName: '双人套餐',
        rightsDescription: '权益说明',
        personCount: 2,
        validDays: 7,
        pricingBasis,
        createdByStaffId: 1,
        items: [snapshot],
      });

      expect(result).toEqual({ id: 31, originalAmountFen: 6600 });
      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            productId: 7,
            version: 1,
            usage: 'scan_ordering',
            originalAmountFen: 6600,
            items: {
              create: [
                expect.objectContaining({
                  menuProductId: 101,
                  quantity: 2,
                  lineAmountFen: 6600,
                  specs: {
                    create: [expect.objectContaining({ specOptionId: 302 })],
                  },
                }),
              ],
            },
          }),
          select: { id: true },
        }),
      );
    });

    it('未配置版本时直接返回空数组；配置版本读取规格快照', async () => {
      const findFirst = jest.fn();
      const db = {
        marketingProductPackageVersion: { findFirst },
      } as unknown as Parameters<
        MarketingPackageService['loadCurrentVersionItems']
      >[0];

      await expect(service.loadCurrentVersionItems(db, 7, 0)).resolves.toEqual(
        [],
      );
      expect(findFirst).not.toHaveBeenCalled();

      findFirst.mockResolvedValue({
        items: [
          {
            menuProductId: 101,
            menuProductNameSnapshot: '招牌牛肉面',
            imageUrlSnapshot: null,
            categoryNameSnapshot: '主食',
            specSignature: '302',
            quantity: 2,
            basePriceFen: 2800,
            specExtraAmountFen: 500,
            unitPriceFen: 3300,
            lineAmountFen: 6600,
            sortOrder: 0,
            specs: [
              {
                specOptionId: 302,
                specGroupNameSnapshot: '份量',
                specOptionNameSnapshot: '大份',
                extraPriceFen: 500,
                sortOrder: 0,
              },
            ],
          },
        ],
      });

      await expect(service.loadCurrentVersionItems(db, 7, 1)).resolves.toEqual([
        snapshot,
      ]);
    });
  });
});
