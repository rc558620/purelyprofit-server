// 空间套餐服务回归：配置可选项过滤停用提成服务；新配置拒绝停用服务，已有快照复检允许保留
import type { PrismaService } from '../../prisma/prisma.service';
import type { AuthenticatedUser } from '../auth/strategies/jwt.strategy';
import type { MarketingProductSpacePackageInputDto } from './dto/marketing-product-space-package.dto';
import type { MarketingSharedService } from './marketing-shared.service';
import { MarketingSpacePackageService } from './marketing-space-package.service';
import type { NormalizedSpacePackageSnapshot } from './marketing-space-package.validator';

const user = { id: 1 } as unknown as AuthenticatedUser;

const disabledCommissionService = {
  id: 5,
  storeId: 18,
  name: '推拿',
  enabled: false,
  deletedAt: null,
};

const deletedCommissionService = {
  ...disabledCommissionService,
  deletedAt: new Date('2026-12-20T00:00:00.000Z'),
};

const newServiceDto = {
  spacePolicy: 'no_fee',
  lines: [
    {
      kind: 'service',
      name: '推拿',
      unit: '次',
      quantity: 1,
      referencePrice: 68,
      serviceMinutes: 30,
      commissionServiceId: 5,
    },
  ],
} as unknown as MarketingProductSpacePackageInputDto;

const disabledSnapshot: NormalizedSpacePackageSnapshot = {
  spacePolicy: 'no_fee',
  includedMinutes: null,
  hourlyRateFen: null,
  referenceSpacePriceFen: 0,
  usageNotes: null,
  applicableSpaceTypes: [],
  lines: [
    {
      kind: 'service',
      lineKey: 'service:disabled-commission',
      productId: null,
      productNameSnapshot: '推拿',
      unitSnapshot: '次',
      categoryNameSnapshot: null,
      imageUrlSnapshot: null,
      specSignature: '',
      quantityPerPack: 1,
      basePriceFen: 6800,
      specExtraAmountFen: 0,
      unitPriceFen: 6800,
      unitCostFen: null,
      serviceMinutes: 30,
      commissionServiceId: 5,
      commissionServiceNameSnapshot: '推拿',
      lineAmountFen: 6800,
      sortOrder: 0,
      specs: [],
    },
  ],
  originalAmountFen: 6800,
};

const versionRecord = {
  id: 90,
  version: 1,
  spacePolicy: 'no_fee',
  spaceIncludedMinutes: null,
  spaceHourlyRateFen: null,
  spaceReferencePriceFen: 0,
  spaceUsageNotes: null,
  originalAmountFen: 6800,
  spaceTypes: [],
  spaceLines: [
    {
      kind: 'service',
      lineKey: 'service:disabled-commission',
      productId: null,
      productNameSnapshot: '推拿',
      unitSnapshot: '次',
      categoryNameSnapshot: null,
      imageUrlSnapshot: null,
      specSignature: '',
      quantityPerPack: 1,
      basePriceFen: 6800,
      specExtraAmountFen: 0,
      unitPriceFen: 6800,
      unitCostFen: null,
      serviceMinutes: 30,
      commissionServiceId: 5,
      commissionServiceNameSnapshot: '推拿',
      lineAmountFen: 6800,
      sortOrder: 0,
      specs: [],
    },
  ],
};

describe('MarketingSpacePackageService · 配置可选项与提成服务校验', () => {
  const prisma = {
    product: { findMany: jest.fn() },
    commissionService: { findMany: jest.fn() },
    spaceType: { findMany: jest.fn() },
    space: { findMany: jest.fn() },
    marketingProductPackageVersion: { findFirst: jest.fn() },
    custodyOrder: { groupBy: jest.fn() },
    scanOrderingMenuProduct: { findMany: jest.fn() },
  };
  const marketingSharedService = {
    resolveMembershipManagedStoreId: jest.fn(),
  };
  let service: MarketingSpacePackageService;

  beforeEach(() => {
    jest.clearAllMocks();
    marketingSharedService.resolveMembershipManagedStoreId.mockResolvedValue(
      18,
    );
    prisma.product.findMany.mockResolvedValue([]);
    prisma.commissionService.findMany.mockResolvedValue([
      { id: 5, name: '推拿' },
    ]);
    prisma.spaceType.findMany.mockResolvedValue([
      { id: 3, storeId: 18, name: '小包' },
    ]);
    prisma.space.findMany.mockResolvedValue([
      { id: 101, storeId: 18, typeId: 3 },
    ]);
    prisma.marketingProductPackageVersion.findFirst.mockResolvedValue(null);
    prisma.custodyOrder.groupBy.mockResolvedValue([]);
    prisma.scanOrderingMenuProduct.findMany.mockResolvedValue([]);
    service = new MarketingSpacePackageService(
      prisma as unknown as PrismaService,
      marketingSharedService as unknown as MarketingSharedService,
    );
  });

  it('提成服务可选项只查询未删除且已启用的配置', async () => {
    const result = await service.getOptions(user, undefined);

    expect(prisma.commissionService.findMany).toHaveBeenCalledWith({
      where: { storeId: 18, enabled: true, deletedAt: null },
      select: { id: true, name: true },
      orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
    });
    expect(result.commissionServices).toEqual([{ id: '5', name: '推拿' }]);
  });

  it('配置可选项返回可用库存（物理库存扣除客存冻结与扫码预留），与保存校验同口径', async () => {
    prisma.product.findMany.mockResolvedValue([
      {
        id: 11,
        name: '嘉士伯',
        category: '啤酒',
        unit: '瓶',
        image: null,
        price: 1000,
        stock: 30,
        scanOrderingMenuProducts: [],
      },
    ]);
    prisma.custodyOrder.groupBy.mockResolvedValue([
      { productId: 11, _sum: { remainingQty: 9 } },
    ]);
    prisma.scanOrderingMenuProduct.findMany.mockResolvedValue([
      { productId: 11, reservedQuantity: 2 },
    ]);

    const result = await service.getOptions(user, undefined);

    expect(result.products).toEqual([
      expect.objectContaining({
        id: '11',
        stock: 30,
        availableStock: 19,
      }),
    ]);
  });

  it('新配置仍拒绝关联已停用的提成服务', async () => {
    prisma.commissionService.findMany.mockResolvedValue([
      disabledCommissionService,
    ]);

    await expect(
      service.resolveForSave(
        prisma as unknown as PrismaService,
        18,
        newServiceDto,
      ),
    ).rejects.toThrow('关联的提成服务配置不存在、已停用或已删除，请重新选择');
  });

  it('已有快照修改非套餐字段复检时允许保留已停用提成服务关联', async () => {
    prisma.commissionService.findMany.mockResolvedValue([
      disabledCommissionService,
    ]);

    await expect(
      service.assertSnapshotFeasible(
        prisma as unknown as PrismaService,
        18,
        disabledSnapshot,
        6800,
      ),
    ).resolves.toBeUndefined();
  });

  it('已上架套餐重新上架复检时允许保留已停用提成服务关联', async () => {
    prisma.commissionService.findMany.mockResolvedValue([
      disabledCommissionService,
    ]);
    prisma.marketingProductPackageVersion.findFirst.mockResolvedValue(
      versionRecord,
    );

    await expect(
      service.assertListable(
        prisma as unknown as PrismaService,
        18,
        7,
        1,
        6800,
      ),
    ).resolves.toBeUndefined();
  });

  it('上架/保存复检按可用库存口径：扣除客存冻结与扫码点餐预留后不足即拒绝', async () => {
    prisma.product.findMany.mockResolvedValue([
      {
        id: 11,
        storeId: 18,
        name: '嘉士伯',
        unit: '瓶',
        category: '啤酒',
        image: null,
        price: 1000,
        costPrice: 600,
        stock: 30,
        isActive: true,
        deletedAt: null,
        scanOrderingMenuProducts: [],
      },
    ]);
    prisma.custodyOrder.groupBy.mockResolvedValue([
      { productId: 11, _sum: { remainingQty: 9 } },
    ]);
    prisma.scanOrderingMenuProduct.findMany.mockResolvedValue([
      { productId: 11, reservedQuantity: 2 },
    ]);
    const goodsSnapshot: NormalizedSpacePackageSnapshot = {
      ...disabledSnapshot,
      lines: [
        {
          kind: 'goods',
          lineKey: 'goods:11',
          productId: 11,
          productNameSnapshot: '嘉士伯',
          unitSnapshot: '瓶',
          categoryNameSnapshot: '啤酒',
          imageUrlSnapshot: null,
          specSignature: '',
          quantityPerPack: 20,
          basePriceFen: 1000,
          specExtraAmountFen: 0,
          unitPriceFen: 1000,
          unitCostFen: 600,
          serviceMinutes: null,
          commissionServiceId: null,
          commissionServiceNameSnapshot: null,
          lineAmountFen: 20_000,
          sortOrder: 0,
          specs: [],
        },
      ],
      originalAmountFen: 20_000,
    };

    await expect(
      service.assertSnapshotFeasible(
        prisma as unknown as PrismaService,
        18,
        goodsSnapshot,
        20_000,
      ),
    ).rejects.toThrow('套餐商品「嘉士伯」可用库存不足：需要 20，当前可用 19');
  });

  it('提成服务软删除后新配置仍拒绝，已有快照普通更新与重新上架复检允许保留关联', async () => {
    prisma.commissionService.findMany.mockResolvedValue([
      deletedCommissionService,
    ]);

    await expect(
      service.resolveForSave(
        prisma as unknown as PrismaService,
        18,
        newServiceDto,
      ),
    ).rejects.toThrow('关联的提成服务配置不存在、已停用或已删除，请重新选择');
    await expect(
      service.assertSnapshotFeasible(
        prisma as unknown as PrismaService,
        18,
        disabledSnapshot,
        6800,
      ),
    ).resolves.toBeUndefined();

    prisma.marketingProductPackageVersion.findFirst.mockResolvedValue(
      versionRecord,
    );
    await expect(
      service.assertListable(
        prisma as unknown as PrismaService,
        18,
        7,
        1,
        6800,
      ),
    ).resolves.toBeUndefined();
  });
});
