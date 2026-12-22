import { BadRequestException } from '@nestjs/common';
import type { PrismaService } from '../../prisma/prisma.service';
import type { AuthenticatedUser } from '../auth/strategies/jwt.strategy';
import type { StoreBusinessCapabilityService } from '../stores/store-business-capability.service';
import type {
  CreateMarketingProductDto,
  UpdateMarketingProductDto,
} from './dto/marketing-product.dto';
import type { MarketingPackageService } from './marketing-package.service';
import type { NormalizedPackageItemSnapshot } from './marketing-package.validator';
import { MarketingProductsCateringService } from './marketing-products-catering.service';
import { MarketingProductsService } from './marketing-products.service';
import type { MarketingSharedService } from './marketing-shared.service';
import type {
  MarketingProductPackageItemRow,
  MarketingProductRow,
} from './marketing.types';
import { MarketingProductsSpaceService } from './marketing-products-space.service';

const user: AuthenticatedUser = {
  id: 1,
  email: 'boss@example.com',
  phone: '13800138000',
  name: '老板',
  createdAt: new Date('2026-05-12T00:00:00.000Z'),
  updatedAt: new Date('2026-05-13T00:00:00.000Z'),
  lastActiveAt: null,
  currentMembership: {
    staffId: 1,
    storeId: 18,
    role: 'staff',
    permissions: ['*'],
    isActive: true,
    subjectType: 'owner',
    linkedEmployeeId: null,
    subAccountId: null,
    subAccountRole: null,
    subAccountStatus: null,
    subAccountAssigned: false,
    canAccessHome: true,
    canUseHandover: false,
  },
};

const snapshot: NormalizedPackageItemSnapshot = {
  menuProductId: 101,
  menuProductNameSnapshot: '招牌牛肉面',
  imageUrlSnapshot: null,
  categoryNameSnapshot: '主食',
  specSignature: '302',
  quantity: 2,
  basePriceFen: 5900,
  specExtraAmountFen: 500,
  unitPriceFen: 6400,
  lineAmountFen: 12800,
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

const buildItemRow = (
  overrides: Partial<MarketingProductPackageItemRow> = {},
): MarketingProductPackageItemRow => ({
  menuProductId: 101,
  menuProductName: '招牌牛肉面',
  imageUrl: 'https://cdn.example.com/beef-noodles.jpg',
  categoryName: '主食',
  specOptionIds: [302],
  specNames: ['大份'],
  specs: [
    {
      specOptionId: 302,
      specGroupName: '份量',
      specOptionName: '大份',
      extraPriceFen: 500,
      sortOrder: 0,
    },
  ],
  quantity: 2,
  unitPriceFen: 6400,
  lineAmountFen: 12800,
  sortOrder: 0,
  ...overrides,
});

const buildProductRow = (
  overrides: Partial<MarketingProductRow> = {},
): MarketingProductRow => ({
  id: 7,
  storeId: 18,
  categoryId: 3,
  categoryName: '主食套餐',
  name: '双人套餐',
  price: 8800,
  originalPrice: 12800,
  costPrice: 4000,
  image: null,
  descriptionTitle: null,
  description: '权益说明',
  stock: 20,
  durationMinutes: null,
  personCount: 2,
  unit: null,
  type: 'voucher',
  usage: 'scan_ordering',
  packageVersion: 1,
  packageOriginalAmountFen: 12800,
  packageItems: [buildItemRow()],
  packageKind: 'catering_fixed',
  spacePackage: null,
  validDays: 7,
  billingMode: 'items',
  hourlyRate: null,
  countdownMinutes: null,
  countdownPrice: null,
  autoCheckout: false,
  showGroupBuyTag: true,
  isActive: true,
  createdAt: new Date('2026-12-15T00:00:00.000Z'),
  updatedAt: new Date('2026-12-15T00:00:00.000Z'),
  ...overrides,
});

const buildVersionRecord = (version = 1) => ({
  id: 10 + version,
  productId: 7,
  version,
  usage: 'scan_ordering',
  packageName: '双人套餐',
  rightsDescription: '权益说明',
  personCount: 2,
  validDays: 7,
  originalAmountFen: 12800,
  pricingBasis: null,
  createdByStaffId: 1,
  createdAt: new Date('2026-12-15T00:00:00.000Z'),
  items: [
    {
      id: 21,
      versionId: 10 + version,
      menuProductId: 101,
      menuProductNameSnapshot: '招牌牛肉面',
      imageUrlSnapshot: 'https://cdn.example.com/beef-noodles.jpg',
      categoryNameSnapshot: '主食',
      specSignature: '302',
      quantity: 2,
      basePriceFen: 5900,
      specExtraAmountFen: 500,
      unitPriceFen: 6400,
      lineAmountFen: 12800,
      sortOrder: 0,
      createdAt: new Date('2026-12-15T00:00:00.000Z'),
      specs: [
        {
          id: 31,
          packageItemId: 21,
          specOptionId: 302,
          specGroupNameSnapshot: '份量',
          specOptionNameSnapshot: '大份',
          extraPriceFen: 500,
          sortOrder: 0,
          createdAt: new Date('2026-12-15T00:00:00.000Z'),
        },
      ],
    },
  ],
});

const buildProductRecord = (overrides: Record<string, unknown> = {}) => ({
  id: 7,
  storeId: 18,
  categoryId: 3,
  category: { name: '主食套餐' },
  name: '双人套餐',
  price: 8800,
  originalPrice: 12800,
  costPrice: 4000,
  image: null,
  descriptionTitle: null,
  description: '权益说明',
  stock: 20,
  durationMinutes: null,
  personCount: 2,
  unit: null,
  type: 'voucher',
  usage: 'scan_ordering',
  packageVersion: 1,
  validDays: 7,
  billingMode: 'items',
  hourlyRate: null,
  countdownMinutes: null,
  countdownPrice: null,
  autoCheckout: false,
  showGroupBuyTag: true,
  isActive: true,
  createdAt: new Date('2026-12-15T00:00:00.000Z'),
  updatedAt: new Date('2026-12-15T00:00:00.000Z'),
  packageVersions: [buildVersionRecord()],
  ...overrides,
});

const buildCreatedProduct = (overrides: Record<string, unknown> = {}) => ({
  id: 7,
  storeId: 18,
  categoryId: 3,
  name: '双人套餐',
  price: 8800,
  originalPrice: 12800,
  costPrice: 4000,
  image: null,
  descriptionTitle: null,
  description: '权益说明',
  stock: 20,
  durationMinutes: null,
  personCount: 2,
  unit: null,
  type: 'voucher',
  usage: 'scan_ordering',
  packageVersion: 1,
  validDays: 7,
  billingMode: 'items',
  hourlyRate: null,
  countdownMinutes: null,
  countdownPrice: null,
  autoCheckout: false,
  showGroupBuyTag: true,
  isActive: true,
  createdAt: new Date('2026-12-15T00:00:00.000Z'),
  updatedAt: new Date('2026-12-15T00:00:00.000Z'),
  ...overrides,
});

describe('MarketingProductsService · 餐饮固定套餐', () => {
  const prisma = {
    $transaction: jest.fn(),
    marketingProduct: {
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
      findUniqueOrThrow: jest.fn(),
      findMany: jest.fn(),
      count: jest.fn(),
      delete: jest.fn(),
    },
    clubVoucherOrder: { count: jest.fn() },
    marketingProductPackageVersion: { update: jest.fn(), create: jest.fn() },
  };
  const marketingSharedService = {
    ensureMarketingStoreAccess: jest.fn(),
    findProductCategoryOrThrow: jest.fn(),
    resolveMembershipManagedStoreId: jest.fn(),
    findProductOrThrow: jest.fn(),
  };
  const storeBusinessCapabilityService = {
    getCapabilitiesByStoreId: jest.fn(),
  };
  const packageService = {
    resolveItemsForSave: jest.fn(),
    loadCurrentVersionItems: jest.fn(),
    createVersion: jest.fn(),
    buildPricingBasis: jest.fn((input: unknown) => input),
  };

  let service: MarketingProductsService;

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.$transaction.mockImplementation(
      (callback: (client: unknown) => Promise<unknown>) => callback(prisma),
    );
    marketingSharedService.ensureMarketingStoreAccess.mockResolvedValue(
      undefined,
    );
    marketingSharedService.findProductCategoryOrThrow.mockResolvedValue({
      id: 3,
      storeId: 18,
    });
    marketingSharedService.resolveMembershipManagedStoreId.mockResolvedValue(
      18,
    );
    storeBusinessCapabilityService.getCapabilitiesByStoreId.mockResolvedValue({
      businessMode: 'catering',
      isCateringStore: true,
      isGeneralStore: false,
      canUseMarketingProductListing: true,
    });
    packageService.resolveItemsForSave.mockResolvedValue([snapshot]);
    packageService.loadCurrentVersionItems.mockResolvedValue([snapshot]);
    packageService.createVersion.mockResolvedValue({
      id: 31,
      originalAmountFen: 12800,
    });
    prisma.marketingProduct.create.mockResolvedValue(buildCreatedProduct());
    prisma.marketingProduct.update.mockResolvedValue(buildCreatedProduct());
    prisma.marketingProduct.findUniqueOrThrow.mockResolvedValue(
      buildProductRecord(),
    );
    prisma.marketingProduct.delete.mockResolvedValue(undefined);
    prisma.clubVoucherOrder.count.mockResolvedValue(0);

    const cateringService = new MarketingProductsCateringService(
      prisma as unknown as PrismaService,
      packageService as unknown as MarketingPackageService,
    );
    service = new MarketingProductsService(
      prisma as unknown as PrismaService,
      marketingSharedService as unknown as MarketingSharedService,
      storeBusinessCapabilityService as unknown as StoreBusinessCapabilityService,
      cateringService,
      {} as unknown as MarketingProductsSpaceService,
    );
  });

  const createDto = (
    overrides: Partial<CreateMarketingProductDto> = {},
  ): CreateMarketingProductDto =>
    ({
      name: '双人套餐',
      categoryId: 3,
      price: 88,
      originalPrice: 128,
      costPrice: 40,
      type: 'voucher',
      validDays: 7,
      personCount: 2,
      description: '权益说明',
      packageItems: [{ menuProductId: 101, specOptionIds: [302], quantity: 2 }],
      ...overrides,
    }) as CreateMarketingProductDto;

  it('创建餐饮团购券：服务端派生 usage/type 并同事务写入商品与版本 1', async () => {
    const result = await service.createProduct(user, 18, createDto());

    expect(packageService.resolveItemsForSave).toHaveBeenCalledWith(
      prisma,
      18,
      expect.any(Array),
    );
    expect(prisma.marketingProduct.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          type: 'voucher',
          usage: 'scan_ordering',
          packageVersion: 1,
          billingMode: 'items',
          hourlyRate: null,
          countdownMinutes: null,
          countdownPrice: null,
          autoCheckout: false,
          durationMinutes: null,
        }),
      }),
    );
    expect(packageService.createVersion).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({
        productId: 7,
        version: 1,
        usage: 'scan_ordering',
        packageName: '双人套餐',
        rightsDescription: '权益说明',
        validDays: 7,
        createdByStaffId: 1,
        items: [snapshot],
      }),
    );
    expect(result).toMatchObject({
      id: '7',
      usage: 'scan_ordering',
      packageVersion: 1,
      packageOriginalAmount: 128,
      packageItems: [
        expect.objectContaining({
          menuProductId: '101',
          menuProductName: '招牌牛肉面',
          imageUrl: 'https://cdn.example.com/beef-noodles.jpg',
          quantity: 2,
          unitPrice: 64,
          lineAmount: 128,
        }),
      ],
    });
  });

  it('创建餐饮团购券拒绝非餐饮类型与非套餐计费字段', async () => {
    await expect(
      service.createProduct(user, 18, createDto({ type: 'service' })),
    ).rejects.toThrow('仅支持餐饮团购券商品');
    await expect(
      service.createProduct(user, 18, createDto({ hourlyRate: 40 })),
    ).rejects.toThrow('不支持计时单价');
    await expect(
      service.createProduct(user, 18, createDto({ billingMode: 'timed' })),
    ).rejects.toThrow('不支持开台计费方式');
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('创建餐饮团购券拒绝空套餐与售价高于套餐原价合计', async () => {
    packageService.resolveItemsForSave.mockResolvedValueOnce([]);
    await expect(service.createProduct(user, 18, createDto())).rejects.toThrow(
      '必须配置固定套餐内容',
    );
    expect(prisma.marketingProduct.create).not.toHaveBeenCalled();

    packageService.resolveItemsForSave.mockResolvedValueOnce([
      { ...snapshot, lineAmountFen: 5000 },
    ]);
    await expect(
      service.createProduct(user, 18, createDto({ price: 60 })),
    ).rejects.toThrow('套餐售价不得高于套餐菜品原价合计');
    expect(packageService.createVersion).not.toHaveBeenCalled();
  });

  it('创建时校验分类归属门店，跨店分类被拒绝', async () => {
    marketingSharedService.findProductCategoryOrThrow.mockResolvedValueOnce({
      id: 3,
      storeId: 99,
    });
    await expect(service.createProduct(user, 18, createDto())).rejects.toThrow(
      '产品分类不属于当前门店',
    );
    expect(packageService.resolveItemsForSave).not.toHaveBeenCalled();
  });

  it('非餐饮门店保持 space 创建链路，且拒绝携带套餐内容', async () => {
    storeBusinessCapabilityService.getCapabilitiesByStoreId.mockResolvedValue({
      businessMode: 'general',
      isCateringStore: false,
      isGeneralStore: true,
      canUseMarketingProductListing: true,
    });
    await expect(service.createProduct(user, 18, createDto())).rejects.toThrow(
      '仅餐饮门店可配置固定套餐内容',
    );

    prisma.marketingProduct.create.mockResolvedValueOnce(
      buildProductRecord({
        usage: 'space',
        packageVersion: 0,
        packageVersions: [],
        type: 'service',
      }),
    );
    const result = await service.createProduct(
      user,
      18,
      createDto({ packageItems: undefined, type: 'service' }),
    );
    expect(prisma.marketingProduct.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          usage: 'space',
          packageVersion: 0,
          type: 'service',
        }),
      }),
    );
    expect(result.usage).toBe('space');
    expect(result.packageItems).toEqual([]);
  });

  it('列表按当前门店业态过滤 usage，并回显当前套餐明细', async () => {
    prisma.marketingProduct.findMany.mockResolvedValue([buildProductRecord()]);
    prisma.marketingProduct.count.mockResolvedValue(1);

    const result = await service.listProducts(user, {});

    expect(prisma.marketingProduct.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { storeId: 18, usage: 'scan_ordering' },
      }),
    );
    expect(result.items[0]).toMatchObject({
      usage: 'scan_ordering',
      packageVersion: 1,
      packageOriginalAmount: 128,
      packageItems: [
        expect.objectContaining({
          menuProductId: '101',
          specOptionIds: ['302'],
          specNames: ['大份'],
        }),
      ],
    });
  });

  it('编辑餐饮套餐：定价/套餐变更生成新版本，旧版本只读不改写', async () => {
    marketingSharedService.findProductOrThrow.mockResolvedValue(
      buildProductRow(),
    );
    prisma.marketingProduct.update.mockResolvedValue(
      buildCreatedProduct({ packageVersion: 2 }),
    );
    prisma.marketingProduct.findUniqueOrThrow.mockResolvedValue(
      buildProductRecord({
        packageVersion: 2,
        packageVersions: [buildVersionRecord(2)],
      }),
    );

    await service.updateProduct(user, 7, {
      price: 88,
      packageItems: [{ menuProductId: 101, specOptionIds: [302], quantity: 2 }],
    } as UpdateMarketingProductDto);

    expect(packageService.createVersion).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({ productId: 7, version: 2 }),
    );
    expect(prisma.marketingProduct.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 7 },
        data: expect.objectContaining({
          packageVersion: 2,
          type: 'voucher',
          usage: 'scan_ordering',
          price: 8800,
        }),
      }),
    );
    expect(prisma.marketingProductPackageVersion.update).not.toHaveBeenCalled();
    expect(prisma.marketingProductPackageVersion.create).not.toHaveBeenCalled();
  });

  it('编辑仅库存/上下架无关字段不生成新版本', async () => {
    marketingSharedService.findProductOrThrow.mockResolvedValue(
      buildProductRow(),
    );
    await service.updateProduct(user, 7, {
      stock: 30,
    } as UpdateMarketingProductDto);

    expect(packageService.loadCurrentVersionItems).toHaveBeenCalledWith(
      prisma,
      7,
      1,
    );
    expect(packageService.createVersion).not.toHaveBeenCalled();
    const updateData = prisma.marketingProduct.update.mock.calls[0]?.[0]
      ?.data as Record<string, unknown>;
    expect(updateData.packageVersion).toBeUndefined();
    expect(updateData.stock).toBe(30);
  });

  it('编辑库存携带原值走条件更新，原值不匹配时拒绝覆盖同期扣减', async () => {
    marketingSharedService.findProductOrThrow.mockResolvedValue(
      buildProductRow(),
    );
    prisma.marketingProduct.updateMany.mockResolvedValueOnce({ count: 1 });
    prisma.marketingProduct.findUniqueOrThrow.mockResolvedValue(
      buildCreatedProduct({ stock: 5 }),
    );

    await service.updateProduct(user, 7, {
      stock: 5,
      stockBase: 0,
    } as UpdateMarketingProductDto);

    expect(prisma.marketingProduct.updateMany).toHaveBeenCalledWith({
      where: { id: 7, stock: 0 },
      data: expect.objectContaining({ stock: 5 }),
    });
    expect(prisma.marketingProduct.update).not.toHaveBeenCalled();

    prisma.marketingProduct.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(
      service.updateProduct(user, 7, {
        stock: 2,
        stockBase: 0,
      } as UpdateMarketingProductDto),
    ).rejects.toThrow('商品库存已变化，请刷新后重试');
  });

  it('编辑携带套餐基准版本：版本不一致提示刷新，版本一致走条件更新', async () => {
    marketingSharedService.findProductOrThrow.mockResolvedValue(
      buildProductRow({ packageVersion: 1 }),
    );

    await expect(
      service.updateProduct(user, 7, {
        description: '只改说明',
        packageVersionBase: 0,
      } as UpdateMarketingProductDto),
    ).rejects.toThrow('商品套餐已被其他店员更新，请刷新后重试');
    expect(prisma.$transaction).not.toHaveBeenCalled();

    prisma.marketingProduct.updateMany.mockResolvedValueOnce({ count: 1 });
    prisma.marketingProduct.findUniqueOrThrow.mockResolvedValue(
      buildCreatedProduct({ packageVersion: 2 }),
    );
    await service.updateProduct(user, 7, {
      description: '只改说明',
      packageVersionBase: 1,
    } as UpdateMarketingProductDto);

    expect(prisma.marketingProduct.updateMany).toHaveBeenCalledWith({
      where: { id: 7, packageVersion: 1 },
      data: expect.objectContaining({
        description: '只改说明',
        packageVersion: 2,
      }),
    });
    expect(prisma.marketingProduct.update).not.toHaveBeenCalled();

    prisma.marketingProduct.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(
      service.updateProduct(user, 7, {
        description: '并发冲突',
        packageVersionBase: 1,
      } as UpdateMarketingProductDto),
    ).rejects.toThrow('商品套餐已被其他店员更新，请刷新后重试');
  });

  it('上架餐饮套餐必须当前版本非空且仍可履约；空套餐禁止上架', async () => {
    marketingSharedService.findProductOrThrow.mockResolvedValueOnce(
      buildProductRow({
        isActive: false,
        packageVersion: 0,
        packageItems: [],
        packageOriginalAmountFen: 0,
      }),
    );
    await expect(
      service.toggleProduct(user, 7, { isActive: true }),
    ).rejects.toThrow('套餐明细为空');
    expect(prisma.marketingProduct.update).not.toHaveBeenCalled();

    marketingSharedService.findProductOrThrow.mockResolvedValueOnce(
      buildProductRow({ isActive: false }),
    );
    prisma.marketingProduct.update.mockResolvedValueOnce(
      buildProductRecord({ isActive: true }),
    );
    const result = await service.toggleProduct(user, 7, { isActive: true });
    expect(packageService.resolveItemsForSave).toHaveBeenCalledWith(
      prisma,
      18,
      [
        {
          menuProductId: 101,
          specOptionIds: [302],
          quantity: 2,
          sortOrder: 0,
        },
      ],
    );
    expect(result.isActive).toBe(true);
  });

  it('已售出团购券的商品禁止删除，无券商品可正常删除', async () => {
    marketingSharedService.findProductOrThrow.mockResolvedValue(
      buildProductRow(),
    );
    prisma.clubVoucherOrder.count.mockResolvedValueOnce(1);
    await expect(service.deleteProduct(user, 7)).rejects.toThrow(
      '已有售出团购券',
    );
    expect(prisma.marketingProduct.delete).not.toHaveBeenCalled();

    prisma.clubVoucherOrder.count.mockResolvedValueOnce(0);
    await service.deleteProduct(user, 7);
    expect(prisma.marketingProduct.delete).toHaveBeenCalledWith({
      where: { id: 7 },
    });
  });

  it('餐饮商品用途与门店业态不一致时拒绝编辑/上下架', async () => {
    marketingSharedService.findProductOrThrow.mockResolvedValue(
      buildProductRow({ usage: 'space' }),
    );
    await expect(
      service.updateProduct(user, 7, {} as UpdateMarketingProductDto),
    ).rejects.toThrow('商品用途与当前门店业态不一致');
    await expect(
      service.toggleProduct(user, 7, { isActive: false }),
    ).rejects.toThrow(BadRequestException);
  });
});
