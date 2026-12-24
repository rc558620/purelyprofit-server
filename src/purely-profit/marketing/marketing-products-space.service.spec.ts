// 空间商品上架开关回归：SPACE_PACKAGE_ENABLED=false 时空间套餐禁止重新上架，普通空间券与下架不受影响
import { BadRequestException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { PrismaService } from '../../prisma/prisma.service';
import type { AuthenticatedUser } from '../auth/strategies/jwt.strategy';
import type { StoreBusinessCapabilityService } from '../stores/store-business-capability.service';
import type { MarketingProductRow } from './marketing.types';
import type { MarketingSpacePackageService } from './marketing-space-package.service';
import type { MarketingProductsCateringService } from './marketing-products-catering.service';
import { MarketingProductsSpaceService } from './marketing-products-space.service';
import { MarketingProductsService } from './marketing-products.service';
import type { MarketingSharedService } from './marketing-shared.service';

const user = { id: 1 } as unknown as AuthenticatedUser;

const buildProductRow = (
  overrides: Partial<MarketingProductRow> = {},
): MarketingProductRow => ({
  id: 7,
  storeId: 18,
  categoryId: 3,
  categoryName: '空间套餐',
  name: '欢聚套餐',
  price: 8800,
  originalPrice: 12800,
  costPrice: 4000,
  image: null,
  descriptionTitle: null,
  description: null,
  stock: 20,
  durationMinutes: null,
  personCount: 2,
  unit: null,
  type: 'voucher',
  usage: 'space',
  packageVersion: 1,
  packageOriginalAmountFen: 12800,
  packageItems: [],
  packageKind: 'space_fixed',
  spacePackage: null,
  validDays: 30,
  billingMode: 'items',
  hourlyRate: null,
  countdownMinutes: null,
  countdownPrice: null,
  autoCheckout: false,
  showGroupBuyTag: true,
  isActive: false,
  createdAt: new Date('2026-12-15T00:00:00.000Z'),
  updatedAt: new Date('2026-12-15T00:00:00.000Z'),
  ...overrides,
});

describe('MarketingProductsSpaceService · 空间套餐上架开关', () => {
  const prisma = {
    marketingProduct: {
      update: jest.fn(),
    },
  };
  const spacePackageService = {
    assertListable: jest.fn(),
  };
  const marketingSharedService = {
    ensureMarketingStoreAccess: jest.fn(),
    findProductOrThrow: jest.fn(),
  };
  const storeBusinessCapabilityService = {
    getCapabilitiesByStoreId: jest.fn(),
  };
  const buildConfigService = (enabled: boolean) =>
    ({
      get: jest.fn((key: string) =>
        key === 'spacePackage.enabled' ? enabled : undefined,
      ),
    }) as unknown as ConfigService;

  const buildServices = (enabled: boolean) => {
    const spaceService = new MarketingProductsSpaceService(
      prisma as unknown as PrismaService,
      spacePackageService as unknown as MarketingSpacePackageService,
      buildConfigService(enabled),
    );
    const service = new MarketingProductsService(
      prisma as unknown as PrismaService,
      marketingSharedService as unknown as MarketingSharedService,
      storeBusinessCapabilityService as unknown as StoreBusinessCapabilityService,
      {} as unknown as MarketingProductsCateringService,
      spaceService,
    );
    return { service, spaceService };
  };

  beforeEach(() => {
    jest.clearAllMocks();
    marketingSharedService.ensureMarketingStoreAccess.mockResolvedValue(
      undefined,
    );
    storeBusinessCapabilityService.getCapabilitiesByStoreId.mockResolvedValue({
      isCateringStore: false,
      isGeneralStore: true,
    });
    prisma.marketingProduct.update.mockImplementation(
      (args: { data: { isActive: boolean } }) =>
        Promise.resolve(buildProductRow({ isActive: args.data.isActive })),
    );
  });

  it('关闭开关后禁止重新上架空间套餐，且不写商品状态', async () => {
    const { service } = buildServices(false);
    marketingSharedService.findProductOrThrow.mockResolvedValue(
      buildProductRow({ isActive: false }),
    );

    await expect(
      service.toggleProduct(user, 7, { isActive: true }),
    ).rejects.toThrow(BadRequestException);
    await expect(
      service.toggleProduct(user, 7, { isActive: true }),
    ).rejects.toThrow('空间团购套餐功能已暂停新建与销售');
    expect(prisma.marketingProduct.update).not.toHaveBeenCalled();
    expect(spacePackageService.assertListable).not.toHaveBeenCalled();
  });

  it('关闭开关不影响普通空间券上架与空间套餐下架', async () => {
    const { service } = buildServices(false);
    marketingSharedService.findProductOrThrow
      .mockResolvedValueOnce(buildProductRow({ packageKind: 'none' }))
      .mockResolvedValueOnce(buildProductRow({ isActive: true }));

    const voucherResult = await service.toggleProduct(user, 7, {
      isActive: true,
    });
    expect(voucherResult.isActive).toBe(true);

    const packageResult = await service.toggleProduct(user, 7, {
      isActive: false,
    });
    expect(packageResult.isActive).toBe(false);
    expect(prisma.marketingProduct.update).toHaveBeenCalledTimes(2);
    expect(spacePackageService.assertListable).not.toHaveBeenCalled();
  });

  it('开关开启时上架空间套餐执行当前版本可履约复检', async () => {
    const { spaceService } = buildServices(true);
    spacePackageService.assertListable.mockResolvedValue(undefined);
    const product = buildProductRow();

    await spaceService.assertSpaceProductListable(product);

    expect(spacePackageService.assertListable).toHaveBeenCalledWith(
      prisma,
      product.storeId,
      product.id,
      product.packageVersion,
      product.price,
    );
  });
});
