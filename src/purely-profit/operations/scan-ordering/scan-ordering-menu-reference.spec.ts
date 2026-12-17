import { ConflictException } from '@nestjs/common';
import type { PrismaService } from '../../../prisma/prisma.service';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import type { CommerceAccessService } from '../../commerce/commerce-access.service';
import type { ScanOrderingMenuQueryService } from './scan-ordering-menu-query.service';
import { ScanOrderingMenuProductService } from './scan-ordering-menu-product.service';
import { ScanOrderingMenuSpecService } from './scan-ordering-menu-spec.service';
import {
  isMenuProductReferenced,
  isSpecGroupReferenced,
  isSpecOptionReferenced,
} from '../../marketing/marketing-package-reference.utils';

jest.mock('../../marketing/marketing-package-reference.utils', () => ({
  isMenuProductReferenced: jest.fn(),
  isSpecOptionReferenced: jest.fn(),
  isSpecGroupReferenced: jest.fn(),
}));

describe('扫码菜单删除 · 团购套餐与未履约券引用保护', () => {
  const user = { id: 1 } as AuthenticatedUser;
  const mockedMenuRef = jest.mocked(isMenuProductReferenced);
  const mockedOptionRef = jest.mocked(isSpecOptionReferenced);
  const mockedGroupRef = jest.mocked(isSpecGroupReferenced);

  const prisma = {
    scanOrderingMenuProduct: {
      findFirst: jest.fn(),
      updateMany: jest.fn(),
    },
    scanOrderingSpecGroup: {
      findFirst: jest.fn(),
      deleteMany: jest.fn(),
    },
    scanOrderingSpecOption: {
      findFirst: jest.fn(),
      deleteMany: jest.fn(),
    },
  };
  const commerceAccessService = { resolveSingleStoreId: jest.fn() };
  const menuQueryService = {
    invalidateMenuCache: jest.fn(),
  };

  const productService = new ScanOrderingMenuProductService(
    prisma as unknown as PrismaService,
    commerceAccessService as unknown as CommerceAccessService,
    menuQueryService as unknown as ScanOrderingMenuQueryService,
  );
  const specService = new ScanOrderingMenuSpecService(
    prisma as unknown as PrismaService,
    commerceAccessService as unknown as CommerceAccessService,
    menuQueryService as unknown as ScanOrderingMenuQueryService,
  );

  beforeEach(() => {
    jest.clearAllMocks();
    commerceAccessService.resolveSingleStoreId.mockResolvedValue(18);
    menuQueryService.invalidateMenuCache.mockResolvedValue(undefined);
    prisma.scanOrderingMenuProduct.findFirst.mockResolvedValue({ id: 11 });
    prisma.scanOrderingMenuProduct.updateMany.mockResolvedValue({ count: 1 });
    prisma.scanOrderingSpecGroup.findFirst.mockResolvedValue({ id: 21 });
    prisma.scanOrderingSpecGroup.deleteMany.mockResolvedValue({ count: 1 });
    prisma.scanOrderingSpecOption.findFirst.mockResolvedValue({ id: 31 });
    prisma.scanOrderingSpecOption.deleteMany.mockResolvedValue({ count: 1 });
    mockedMenuRef.mockResolvedValue(false);
    mockedOptionRef.mockResolvedValue(false);
    mockedGroupRef.mockResolvedValue(false);
  });

  it('菜品被套餐模板或未履约券引用时禁止软删菜单商品', async () => {
    mockedMenuRef.mockResolvedValue(true);

    await expect(productService.removeProduct(user, 11)).rejects.toThrow(
      ConflictException,
    );
    expect(prisma.scanOrderingMenuProduct.updateMany).not.toHaveBeenCalled();
    expect(menuQueryService.invalidateMenuCache).not.toHaveBeenCalled();
  });

  it('菜品无引用时保持原有软删与缓存失效', async () => {
    await productService.removeProduct(user, 11);

    expect(mockedMenuRef).toHaveBeenCalledWith(prisma, 11);
    expect(prisma.scanOrderingMenuProduct.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 11, storeId: 18, deletedAt: null },
        data: expect.objectContaining({ isActive: false }),
      }),
    );
    expect(menuQueryService.invalidateMenuCache).toHaveBeenCalledWith(18);
  });

  it('规格项被套餐模板或未履约券引用时禁止硬删', async () => {
    mockedOptionRef.mockResolvedValue(true);

    await expect(specService.removeSpecOption(user, 31)).rejects.toThrow(
      ConflictException,
    );
    expect(prisma.scanOrderingSpecOption.deleteMany).not.toHaveBeenCalled();
  });

  it('规格组被套餐模板或未履约券引用时禁止硬删', async () => {
    mockedGroupRef.mockResolvedValue(true);

    await expect(specService.removeSpecGroup(user, 21)).rejects.toThrow(
      ConflictException,
    );
    expect(prisma.scanOrderingSpecGroup.deleteMany).not.toHaveBeenCalled();
  });

  it('规格项/组无引用时保持原有删除行为并失效缓存', async () => {
    await specService.removeSpecOption(user, 31);
    await specService.removeSpecGroup(user, 21);

    expect(prisma.scanOrderingSpecOption.deleteMany).toHaveBeenCalled();
    expect(prisma.scanOrderingSpecGroup.deleteMany).toHaveBeenCalled();
    expect(menuQueryService.invalidateMenuCache).toHaveBeenCalledTimes(2);
  });
});
