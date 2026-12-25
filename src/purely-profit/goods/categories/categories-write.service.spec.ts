import { Prisma } from '@prisma/client';
import {
  ForbiddenException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import { CommerceAccessService } from '../../commerce/commerce-access.service';
import { PlatformMembershipAccessService } from '../../member/platform-membership/platform-membership-access.service';
import { PrismaService } from '../../../prisma/prisma.service';
import { buildCategoryResponse } from './categories.mapper';
import {
  clearCategoryProducts,
  createCategoryRecord,
  deleteCategoryRecord,
  findCategoryById,
  findCategoryDuplicateByName,
  renameCategoryProducts,
  updateCategoryRecord,
} from './categories.query';
import { CategoriesWriteService } from './categories-write.service';
import type { CategoryRecord } from './categories.types';

jest.mock('./categories.query', () => ({
  clearCategoryProducts: jest.fn(),
  createCategoryRecord: jest.fn(),
  deleteCategoryRecord: jest.fn(),
  findCategoryById: jest.fn(),
  findCategoryDuplicateByName: jest.fn(),
  renameCategoryProducts: jest.fn(),
  updateCategoryRecord: jest.fn(),
}));

jest.mock('./categories.mapper', () => ({
  buildCategoryResponse: jest.fn(),
}));

describe('CategoriesWriteService', () => {
  let service: CategoriesWriteService;

  const transactionMock = {
    $executeRaw: jest.fn(),
    productCategory: {
      update: jest.fn(),
      delete: jest.fn(),
    },
    product: {
      updateMany: jest.fn(),
    },
    // 分类写操作会连带同步扫码点餐菜单分类（scanOrderingMenu*）
    scanOrderingMenuCategory: {
      findFirst: jest.fn(),
      findMany: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    scanOrderingMenuProduct: {
      updateMany: jest.fn(),
    },
  };

  const prismaService = {
    $transaction: jest.fn(),
  };

  const commerceAccessService = {
    resolveSingleStoreId: jest.fn(),
    ensureCanAccessStore: jest.fn(),
  };

  const platformMembershipAccessService = {
    ensureCategoryQuotaAvailable: jest.fn(),
  };

  const mockedClearCategoryProducts = jest.mocked(clearCategoryProducts);
  const mockedCreateCategoryRecord = jest.mocked(createCategoryRecord);
  const mockedDeleteCategoryRecord = jest.mocked(deleteCategoryRecord);
  const mockedFindCategoryById = jest.mocked(findCategoryById);
  const mockedFindCategoryDuplicateByName = jest.mocked(
    findCategoryDuplicateByName,
  );
  const mockedRenameCategoryProducts = jest.mocked(renameCategoryProducts);
  const mockedUpdateCategoryRecord = jest.mocked(updateCategoryRecord);
  const mockedBuildCategoryResponse = jest.mocked(buildCategoryResponse);

  const user: AuthenticatedUser = {
    id: 1,
    email: 'boss@example.com',
    phone: '13800138000',
    name: '老板',
    createdAt: new Date('2026-05-12T00:00:00.000Z'),
    updatedAt: new Date('2026-05-13T00:00:00.000Z'),
    lastActiveAt: null,
    currentMembership: {
      staffId: 8,
      storeId: 18,
      role: 'owner',
      permissions: ['*'],
      isActive: true,
      subjectType: 'owner',
      linkedEmployeeId: null,
      subAccountId: null,
      subAccountRole: null,
      subAccountStatus: null,
      subAccountAssigned: false,
      canAccessHome: true,
      canUseHandover: true,
    },
  };

  function createCategoryRecordFixture(
    overrides?: Partial<CategoryRecord>,
  ): CategoryRecord {
    return {
      id: 11,
      storeId: 18,
      name: '饮品',
      icon: '🥤',
      createdAt: new Date('2026-05-23T10:00:00.000Z'),
      updatedAt: new Date('2026-05-23T10:05:00.000Z'),
      ...overrides,
    };
  }

  beforeEach(async () => {
    jest.resetAllMocks();

    // 默认走事务，并让扫码点餐侧的分类同步视为「已存在」的最简路径
    prismaService.$transaction.mockImplementation(
      async (callback: (tx: unknown) => Promise<unknown>) =>
        callback(transactionMock),
    );
    transactionMock.$executeRaw.mockResolvedValue(0);
    platformMembershipAccessService.ensureCategoryQuotaAvailable.mockResolvedValue(
      undefined,
    );
    // 默认场景：源分类存在、目标名称不存在，改名单次查询即可完成
    transactionMock.scanOrderingMenuCategory.findMany.mockResolvedValue([
      { id: 1, name: '饮品' },
    ]);
    transactionMock.scanOrderingMenuCategory.findFirst.mockResolvedValue({
      id: 1,
    });
    transactionMock.scanOrderingMenuCategory.create.mockResolvedValue({
      id: 1,
    });
    transactionMock.scanOrderingMenuCategory.update.mockResolvedValue({
      id: 1,
    });
    transactionMock.scanOrderingMenuProduct.updateMany.mockResolvedValue({
      count: 0,
    });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CategoriesWriteService,
        { provide: PrismaService, useValue: prismaService },
        { provide: CommerceAccessService, useValue: commerceAccessService },
        {
          provide: PlatformMembershipAccessService,
          useValue: platformMembershipAccessService,
        },
      ],
    }).compile();

    service = module.get<CategoriesWriteService>(CategoriesWriteService);
  });

  it('create 会校验重名、创建记录并映射返回', async () => {
    const record = createCategoryRecordFixture();
    const response = {
      id: '11',
      name: '饮品',
      icon: '🥤',
      createdAt: record.createdAt.getTime(),
      updatedAt: record.updatedAt.getTime(),
    };

    commerceAccessService.resolveSingleStoreId.mockResolvedValue(18);
    mockedFindCategoryDuplicateByName.mockResolvedValue(null);
    mockedCreateCategoryRecord.mockResolvedValue(record);
    mockedBuildCategoryResponse.mockReturnValue(response);

    await expect(
      service.create(user, { storeId: 18, name: '饮品', icon: '🥤' }),
    ).resolves.toEqual(response);

    expect(mockedFindCategoryDuplicateByName).toHaveBeenCalledWith(
      prismaService,
      {
        storeId: 18,
        name: '饮品',
        excludeId: undefined,
      },
    );
    // 写操作统一在事务内执行，传入的是事务客户端而非 PrismaService
    expect(transactionMock.$executeRaw).toHaveBeenCalled();
    expect(
      platformMembershipAccessService.ensureCategoryQuotaAvailable,
    ).toHaveBeenCalledWith(18, transactionMock);
    expect(mockedCreateCategoryRecord).toHaveBeenCalledWith(transactionMock, {
      storeId: 18,
      name: '饮品',
      icon: '🥤',
    });
    expect(mockedBuildCategoryResponse).toHaveBeenCalledWith(record);
  });

  it('create 在商品分类额度不足时拒绝新增且不写入分类', async () => {
    commerceAccessService.resolveSingleStoreId.mockResolvedValue(18);
    mockedFindCategoryDuplicateByName.mockResolvedValue(null);
    platformMembershipAccessService.ensureCategoryQuotaAvailable.mockRejectedValue(
      new ForbiddenException(
        '当前会员套餐最多可创建 20 个商品分类，请升级会员后继续添加',
      ),
    );

    await expect(
      service.create(user, { storeId: 18, name: '饮品' }),
    ).rejects.toBeInstanceOf(ForbiddenException);

    expect(mockedCreateCategoryRecord).not.toHaveBeenCalled();
  });

  it('create 在分类重名时抛出 ConflictException', async () => {
    commerceAccessService.resolveSingleStoreId.mockResolvedValue(18);
    mockedFindCategoryDuplicateByName.mockResolvedValue({
      id: 99,
      name: '饮品',
    });

    await expect(
      service.create(user, { storeId: 18, name: '饮品' }),
    ).rejects.toBeInstanceOf(ConflictException);

    expect(mockedCreateCategoryRecord).not.toHaveBeenCalled();
  });

  it('create 并发触发 P2002 时转 409，非冲突异常原样抛出', async () => {
    commerceAccessService.resolveSingleStoreId.mockResolvedValue(18);
    mockedFindCategoryDuplicateByName.mockResolvedValue(null);
    prismaService.$transaction.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: '7.8.0',
      }),
    );
    await expect(
      service.create(user, { storeId: 18, name: '饮品' }),
    ).rejects.toBeInstanceOf(ConflictException);

    const failure = new Error('db down');
    prismaService.$transaction.mockRejectedValue(failure);
    await expect(
      service.create(user, { storeId: 18, name: '饮品' }),
    ).rejects.toBe(failure);
  });

  it('update 在分类不存在时抛出 NotFoundException', async () => {
    mockedFindCategoryById.mockResolvedValue(null);

    await expect(
      service.update(user, 11, { name: '酒水' }),
    ).rejects.toBeInstanceOf(NotFoundException);

    expect(commerceAccessService.ensureCanAccessStore).not.toHaveBeenCalled();
  });

  it('update 会校验权限、在事务中更新记录并同步商品分类名称', async () => {
    const category = createCategoryRecordFixture();
    const updated = createCategoryRecordFixture({
      name: '酒水',
      icon: null,
      updatedAt: new Date('2026-05-23T11:00:00.000Z'),
    });
    const response = {
      id: '11',
      name: '酒水',
      createdAt: updated.createdAt.getTime(),
      updatedAt: updated.updatedAt.getTime(),
    };

    mockedFindCategoryById.mockResolvedValue(category);
    commerceAccessService.ensureCanAccessStore.mockResolvedValue(undefined);
    mockedFindCategoryDuplicateByName.mockResolvedValue(null);

    prismaService.$transaction.mockImplementation(
      async (callback: (tx: unknown) => Promise<unknown>) => {
        mockedUpdateCategoryRecord.mockResolvedValue(updated);
        mockedRenameCategoryProducts.mockResolvedValue(undefined);
        return callback(transactionMock);
      },
    );

    mockedBuildCategoryResponse.mockReturnValue(response);

    await expect(
      service.update(user, 11, { name: '酒水', icon: '' }),
    ).resolves.toEqual(response);

    expect(commerceAccessService.ensureCanAccessStore).toHaveBeenCalledWith(
      user,
      18,
      'goods:update',
      '无权操作该门店商品分类',
    );
    expect(mockedFindCategoryDuplicateByName).toHaveBeenCalledWith(
      prismaService,
      {
        storeId: 18,
        name: '酒水',
        excludeId: 11,
      },
    );
    expect(prismaService.$transaction).toHaveBeenCalledTimes(1);
    expect(mockedUpdateCategoryRecord).toHaveBeenCalledWith(
      transactionMock,
      11,
      {
        name: '酒水',
        icon: null,
      },
    );
    expect(mockedRenameCategoryProducts).toHaveBeenCalledWith(transactionMock, {
      storeId: 18,
      categoryId: 11,
      name: '酒水',
    });
    expect(
      transactionMock.scanOrderingMenuCategory.findMany,
    ).toHaveBeenCalledTimes(1);
    expect(
      transactionMock.scanOrderingMenuCategory.findFirst,
    ).not.toHaveBeenCalled();
  });

  it('update 在不修改名称时不触发重命名商品', async () => {
    const category = createCategoryRecordFixture();
    const updated = createCategoryRecordFixture({
      icon: null,
      updatedAt: new Date('2026-05-23T11:00:00.000Z'),
    });
    const response = {
      id: '11',
      name: '饮品',
      createdAt: updated.createdAt.getTime(),
      updatedAt: updated.updatedAt.getTime(),
    };

    mockedFindCategoryById.mockResolvedValue(category);
    commerceAccessService.ensureCanAccessStore.mockResolvedValue(undefined);

    prismaService.$transaction.mockImplementation(
      async (callback: (tx: unknown) => Promise<unknown>) => {
        mockedUpdateCategoryRecord.mockResolvedValue(updated);
        return callback(transactionMock);
      },
    );

    mockedBuildCategoryResponse.mockReturnValue(response);

    await expect(service.update(user, 11, { icon: '' })).resolves.toEqual(
      response,
    );

    expect(mockedFindCategoryDuplicateByName).not.toHaveBeenCalled();
    expect(mockedRenameCategoryProducts).not.toHaveBeenCalled();
  });

  it('remove 会校验权限、在事务中先清空商品分类再删除分类记录', async () => {
    const category = createCategoryRecordFixture();

    mockedFindCategoryById.mockResolvedValue(category);
    commerceAccessService.ensureCanAccessStore.mockResolvedValue(undefined);

    prismaService.$transaction.mockImplementation(
      async (callback: (tx: unknown) => Promise<unknown>) => {
        mockedClearCategoryProducts.mockResolvedValue(undefined);
        mockedDeleteCategoryRecord.mockResolvedValue(undefined);
        return callback(transactionMock);
      },
    );

    await expect(service.remove(user, 11)).resolves.toBeUndefined();

    expect(commerceAccessService.ensureCanAccessStore).toHaveBeenCalledWith(
      user,
      18,
      'goods:delete',
      '无权删除该门店商品分类',
    );
    expect(prismaService.$transaction).toHaveBeenCalledTimes(1);
    expect(mockedClearCategoryProducts).toHaveBeenCalledWith(transactionMock, {
      storeId: 18,
      categoryId: 11,
    });
    expect(mockedDeleteCategoryRecord).toHaveBeenCalledWith(
      transactionMock,
      11,
    );
  });

  it('update 在无字段变更时直接返回，不开启事务也不写库', async () => {
    const response = { id: '11', name: '饮品', createdAt: 1, updatedAt: 2 };
    mockedFindCategoryById.mockResolvedValue(createCategoryRecordFixture());
    commerceAccessService.ensureCanAccessStore.mockResolvedValue(undefined);
    mockedBuildCategoryResponse.mockReturnValue(response);

    await expect(service.update(user, 11, {})).resolves.toEqual(response);

    expect(prismaService.$transaction).not.toHaveBeenCalled();
    expect(mockedUpdateCategoryRecord).not.toHaveBeenCalled();
  });

  it('update 改名遇到同名菜单分类时合并商品并停用源分类', async () => {
    const response = { id: '11', name: '酒水', createdAt: 1, updatedAt: 2 };
    mockedFindCategoryById.mockResolvedValue(createCategoryRecordFixture());
    commerceAccessService.ensureCanAccessStore.mockResolvedValue(undefined);
    mockedFindCategoryDuplicateByName.mockResolvedValue(null);
    mockedUpdateCategoryRecord.mockResolvedValue(
      createCategoryRecordFixture({ name: '酒水' }),
    );
    transactionMock.scanOrderingMenuCategory.findMany.mockResolvedValue([
      { id: 1, name: '饮品' },
      { id: 2, name: '酒水' },
    ]);
    mockedBuildCategoryResponse.mockReturnValue(response);

    await expect(service.update(user, 11, { name: '酒水' })).resolves.toEqual(
      response,
    );

    expect(
      transactionMock.scanOrderingMenuCategory.findMany,
    ).toHaveBeenCalledWith({
      where: { storeId: 18, deletedAt: null, name: { in: ['饮品', '酒水'] } },
      select: { id: true, name: true },
    });
    expect(
      transactionMock.scanOrderingMenuProduct.updateMany,
    ).toHaveBeenCalledWith({
      where: { storeId: 18, categoryId: 1, deletedAt: null },
      data: { categoryId: 2 },
    });
    expect(
      transactionMock.scanOrderingMenuCategory.update,
    ).toHaveBeenCalledWith({
      where: { id: 1 },
      data: { isActive: false, deletedAt: expect.any(Date) },
    });
  });
});
