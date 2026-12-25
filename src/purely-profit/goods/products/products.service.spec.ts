import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import { CommerceAccessService } from '../../commerce/commerce-access.service';
import { PlatformMembershipAccessService } from '../../member/platform-membership/platform-membership-access.service';
import { PrismaService } from '../../../prisma/prisma.service';
import type { ProductResponseDto } from './dto/product.dto';
import {
  ensureProductCategory,
  ensureUniqueProductCode,
  resolveProductCode,
} from './products.domain';
import { buildProductResponse } from './products.mapper';
import {
  createProductRecord,
  deleteProductRecord,
  findProductById,
  findProductScalarById,
  findProductStore,
  queryAllProducts,
  queryProductPage,
  updateProductRecord,
} from './products.query';
import { ProductsScanOrderingSyncService } from './products-scan-ordering-sync.service';
import { ProductsService } from './products.service';
import type { ProductRecord } from './products.types';

/**
 * 扫码菜单同步服务桩：本用例聚焦 ProductsService 的编排，
 * 同步服务的真实行为由 products-scan-ordering-sync.service.spec.ts 覆盖。
 */
const syncServiceMock = {
  validateSpecificationGroups: jest.fn(),
  syncSpecifications: jest.fn().mockResolvedValue(undefined),
  enable: jest.fn().mockResolvedValue(undefined),
  disable: jest.fn().mockResolvedValue(undefined),
  cleanup: jest.fn().mockResolvedValue(undefined),
  assertProductCanBeRemoved: jest.fn().mockResolvedValue(undefined),
  syncProduct: jest.fn().mockResolvedValue(undefined),
  resolveCategory: jest.fn().mockResolvedValue({ id: 1 }),
  invalidateCache: jest.fn().mockResolvedValue(undefined),
};

jest.mock('./products.domain', () => {
  const actual = jest.requireActual('./products.domain');
  return {
    ensureProductCategory: jest.fn(),
    ensureUniqueProductCode: jest.fn(),
    resolveProductCode: jest.fn(),
    // deriveProductProfit / validateDerivedProfit / resolveUpdatedProductProfit
    // 使用真实实现，以便测试 service 层的利润重算逻辑
    deriveProductProfit: actual.deriveProductProfit,
    validateDerivedProfit: actual.validateDerivedProfit,
    resolveUpdatedProductProfit: actual.resolveUpdatedProductProfit,
  };
});

jest.mock('./products.query', () => ({
  createProductRecord: jest.fn(),
  deleteProductRecord: jest.fn(),
  findProductById: jest.fn(),
  findProductScalarById: jest.fn(),
  findProductStore: jest.fn(),
  queryAllProducts: jest.fn(),
  queryProductPage: jest.fn(),
  updateProductRecord: jest.fn(),
}));

jest.mock('./products.mapper', () => ({
  buildProductResponse: jest.fn(),
}));

describe('ProductsService', () => {
  let service: ProductsService;

  const prismaService = {
    // 事务桩：把回调直接放在同一个 prisma 桩上执行，
    // 这样「商品 + 规格 + 菜单同事务」的断言仍能命中 prismaService。
    $transaction: jest.fn(),
    $executeRaw: jest.fn(),
  };

  const configService = {
    get: jest.fn(),
  };

  const commerceAccessService = {
    resolveSingleStoreId: jest.fn(),
    resolveViewStoreId: jest.fn(),
    ensureCanAccessStore: jest.fn(),
  };

  const platformMembershipAccessService = {
    ensureProductQuotaAvailable: jest.fn(),
    ensureCategoryQuotaAvailable: jest.fn(),
  };

  const mockedEnsureProductCategory = jest.mocked(ensureProductCategory);
  const mockedEnsureUniqueProductCode = jest.mocked(ensureUniqueProductCode);
  const mockedResolveProductCode = jest.mocked(resolveProductCode);
  const mockedBuildProductResponse = jest.mocked(buildProductResponse);
  const mockedCreateProductRecord = jest.mocked(createProductRecord);
  const mockedDeleteProductRecord = jest.mocked(deleteProductRecord);
  const mockedFindProductById = jest.mocked(findProductById);
  const mockedFindProductScalarById = jest.mocked(findProductScalarById);
  const mockedFindProductStore = jest.mocked(findProductStore);
  const mockedQueryAllProducts = jest.mocked(queryAllProducts);
  const mockedQueryProductPage = jest.mocked(queryProductPage);
  const mockedUpdateProductRecord = jest.mocked(updateProductRecord);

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

  function createProductRecordFixture(
    overrides?: Partial<ProductRecord>,
  ): ProductRecord {
    const createdAt = new Date('2026-05-23T10:00:00.000Z');

    return {
      id: 11,
      storeId: 18,
      name: '可乐',
      category: '饮品',
      code: 'SKU-001',
      price: 500,
      profit: 200,
      costPrice: 300,
      unit: '瓶',
      stock: 10,
      alertThreshold: 3,
      image: 'https://example.com/coke.png',
      description: '冰镇口感更佳',
      isActive: true,
      createdAt,
      updatedAt: new Date('2026-05-23T10:05:00.000Z'),
      ...overrides,
    };
  }

  function createProductResponseFixture(params?: {
    record?: ProductRecord;
    overrides?: Partial<ProductResponseDto>;
  }): ProductResponseDto {
    const record = params?.record ?? createProductRecordFixture();

    return {
      id: String(record.id),
      storeId: record.storeId,
      name: record.name,
      category: record.category,
      code: record.code,
      price: Number(record.price),
      profit: Number(record.profit),
      // 与 products.mapper 的 deriveProductProfitRate 同口径：利润 / 售价 × 100
      profitRate:
        record.price > 0
          ? (Number(record.profit) / Number(record.price)) * 100
          : 0,
      ...(record.costPrice !== null
        ? { costPrice: Number(record.costPrice) }
        : {}),
      unit: record.unit,
      stock: record.stock,
      alertThreshold: record.alertThreshold,
      ...(record.image ? { image: record.image } : {}),
      ...(record.description ? { description: record.description } : {}),
      isActive: record.isActive,
      scanOrderingEnabled: false,
      specGroups: [],
      createdAt: record.createdAt.getTime(),
      updatedAt: record.updatedAt.getTime(),
      ...params?.overrides,
    };
  }

  function setupListMocks(params?: {
    storeId?: number | null;
    items?: ProductRecord[];
    total?: number;
    responses?: ProductResponseDto[];
  }) {
    const storeId = params?.storeId === undefined ? 18 : params.storeId;
    const items = params?.items ?? [createProductRecordFixture()];
    const total = params?.total ?? items.length;
    const responses =
      params?.responses ??
      items.map((item) => createProductResponseFixture({ record: item }));

    commerceAccessService.resolveViewStoreId.mockResolvedValue(storeId);

    if (storeId !== null) {
      mockedQueryProductPage.mockResolvedValue({
        items,
        total,
      });
      responses.forEach((response) => {
        mockedBuildProductResponse.mockReturnValueOnce(response);
      });
    }

    return {
      storeId,
      items,
      total,
      responses,
    };
  }

  function setupCreateMocks(params?: {
    storeId?: number;
    categoryId?: number | null;
    resolvedCode?: string;
    created?: ProductRecord;
    response?: ProductResponseDto;
    quotaError?: Error;
  }) {
    const storeId = params?.storeId ?? 18;
    const categoryId = params?.categoryId ?? 7;
    const resolvedCode = params?.resolvedCode ?? 'SKU-001';
    const created = params?.created ?? createProductRecordFixture();
    const response =
      params?.response ?? createProductResponseFixture({ record: created });

    commerceAccessService.resolveSingleStoreId.mockResolvedValue(storeId);

    if (params?.quotaError) {
      platformMembershipAccessService.ensureProductQuotaAvailable.mockRejectedValue(
        params.quotaError,
      );
      return { storeId };
    }

    platformMembershipAccessService.ensureProductQuotaAvailable.mockResolvedValue(
      undefined,
    );
    platformMembershipAccessService.ensureCategoryQuotaAvailable.mockResolvedValue(
      undefined,
    );
    mockedEnsureProductCategory.mockResolvedValue(
      categoryId === null ? null : { id: categoryId, name: '饮品' },
    );
    mockedResolveProductCode.mockResolvedValue(resolvedCode);
    mockedCreateProductRecord.mockResolvedValue(created);
    mockedBuildProductResponse.mockReturnValue(response);

    return {
      storeId,
      categoryId,
      resolvedCode,
      created,
      response,
    };
  }

  function setupDetailMocks(params?: {
    row?: ProductRecord;
    response?: ProductResponseDto;
  }) {
    const row = params?.row ?? createProductRecordFixture();
    const response =
      params?.response ?? createProductResponseFixture({ record: row });

    mockedFindProductById.mockResolvedValue(row);
    mockedBuildProductResponse.mockReturnValue(response);

    return {
      row,
      response,
    };
  }

  function setupUpdateMocks(params?: {
    current?: ProductRecord;
    updated?: ProductRecord;
    response?: ProductResponseDto;
    categoryId?: number | null;
    nextCode?: string;
  }) {
    const current = params?.current ?? createProductRecordFixture();
    const updated =
      params?.updated ??
      createProductRecordFixture({
        code: 'SKU-002',
        category: '汽水',
        name: '雪碧',
        image: null,
        description: null,
      });
    const response =
      params?.response ?? createProductResponseFixture({ record: updated });
    const categoryId = params?.categoryId ?? 9;
    const nextCode = params?.nextCode ?? 'SKU-002';

    mockedFindProductScalarById.mockResolvedValue(current);
    mockedEnsureUniqueProductCode.mockResolvedValue(undefined);
    mockedEnsureProductCategory.mockResolvedValue(
      categoryId === null ? null : { id: categoryId, name: '汽水' },
    );
    mockedUpdateProductRecord.mockResolvedValue(updated);
    mockedBuildProductResponse.mockReturnValue(response);

    return {
      current,
      updated,
      response,
      categoryId,
      nextCode,
    };
  }

  function setupRemoveMocks(params?: {
    product?: { id: number; storeId: number } | null;
  }) {
    const product = params?.product ?? {
      id: 11,
      storeId: 18,
    };

    mockedFindProductStore.mockResolvedValue(product);
    mockedDeleteProductRecord.mockResolvedValue(undefined);

    return {
      product,
    };
  }

  beforeEach(async () => {
    jest.resetAllMocks();
    prismaService.$transaction.mockImplementation(
      (callback: (client: unknown) => Promise<unknown>) =>
        callback(prismaService),
    );
    configService.get.mockImplementation((key: string) => {
      if (key === 'app.defaultPageSize') {
        return 20;
      }
      if (key === 'app.maxPageSize') {
        return 100;
      }
      return undefined;
    });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ProductsService,
        { provide: PrismaService, useValue: prismaService },
        { provide: ConfigService, useValue: configService },
        { provide: CommerceAccessService, useValue: commerceAccessService },
        {
          provide: PlatformMembershipAccessService,
          useValue: platformMembershipAccessService,
        },
        { provide: ProductsScanOrderingSyncService, useValue: syncServiceMock },
      ],
    }).compile();

    service = module.get<ProductsService>(ProductsService);
  });

  it('list 在无可查看门店时直接返回空分页结果', async () => {
    setupListMocks({ storeId: null });

    await expect(service.list(user, {})).resolves.toEqual({
      items: [],
      meta: {
        page: 1,
        pageSize: 20,
        total: 0,
        totalPages: 1,
      },
    });

    expect(mockedQueryProductPage).not.toHaveBeenCalled();
    expect(mockedBuildProductResponse).not.toHaveBeenCalled();
  });

  it('list 会串联权限、query 和 mapper 完成列表编排', async () => {
    const row = createProductRecordFixture();
    const response = createProductResponseFixture({
      record: row,
      overrides: {
        costPrice: undefined,
        image: undefined,
        description: undefined,
      },
    });
    const { responses } = setupListMocks({
      items: [row],
      total: 1,
      responses: [response],
    });

    await expect(
      service.list(user, {
        storeId: 18,
        page: 2,
        pageSize: 5,
        keyword: '可乐',
        category: '饮品',
        isActive: true,
        sortBy: 'price_desc',
      }),
    ).resolves.toEqual({
      items: responses,
      meta: {
        page: 2,
        pageSize: 5,
        total: 1,
        totalPages: 1,
      },
    });

    expect(mockedQueryProductPage).toHaveBeenCalledWith(prismaService, {
      storeId: 18,
      query: {
        storeId: 18,
        page: 2,
        pageSize: 5,
        keyword: '可乐',
        category: '饮品',
        isActive: true,
        sortBy: 'price_desc',
      },
      skip: 5,
      take: 5,
    });
    expect(mockedBuildProductResponse).toHaveBeenNthCalledWith(1, row, 0, [
      row,
    ]);
  });

  it('listOptions 在无可查看门店时直接返回空列表', async () => {
    commerceAccessService.resolveViewStoreId.mockResolvedValue(null);

    await expect(service.listOptions(user, {})).resolves.toEqual({ items: [] });

    expect(mockedQueryAllProducts).not.toHaveBeenCalled();
    expect(mockedBuildProductResponse).not.toHaveBeenCalled();
  });

  it('listOptions 会一次拉取全量商品并交给 mapper 输出（不分页）', async () => {
    const row = createProductRecordFixture();
    const response = createProductResponseFixture({ record: row });
    commerceAccessService.resolveViewStoreId.mockResolvedValue(18);
    mockedQueryAllProducts.mockResolvedValue([row]);
    mockedBuildProductResponse.mockReturnValueOnce(response);

    await expect(service.listOptions(user, { storeId: 18 })).resolves.toEqual({
      items: [response],
    });

    expect(mockedQueryAllProducts).toHaveBeenCalledWith(prismaService, {
      storeId: 18,
    });
    expect(mockedBuildProductResponse).toHaveBeenNthCalledWith(1, row, 0, [
      row,
    ]);
  });

  it('detail 会查询商品、校验访问权限并交给 mapper 输出', async () => {
    const row = createProductRecordFixture();
    const response = createProductResponseFixture({
      record: row,
      overrides: {
        costPrice: undefined,
        image: undefined,
        description: undefined,
      },
    });
    setupDetailMocks({ row, response });

    await expect(service.detail(user, 11)).resolves.toEqual(response);

    expect(mockedFindProductById).toHaveBeenCalledWith(prismaService, 11);
    expect(commerceAccessService.ensureCanAccessStore).toHaveBeenCalledWith(
      user,
      18,
      'goods:view',
      '无权查看该门店商品',
    );
    expect(mockedBuildProductResponse).toHaveBeenCalledWith(row);
  });

  it('create 只编排额度校验、domain、query 和 mapper', async () => {
    const created = createProductRecordFixture();
    const response = createProductResponseFixture({
      record: created,
      overrides: {
        costPrice: undefined,
        image: undefined,
        description: undefined,
      },
    });
    const { storeId, categoryId, resolvedCode } = setupCreateMocks({
      created,
      response,
    });

    await expect(
      service.create(user, {
        storeId,
        category: ' 饮品 ',
        code: 'SKU-001',
        name: ' 可乐 ',
        price: 5,
        costPrice: 3,
        unit: ' 瓶 ',
        stock: 10,
        alertThreshold: 3,
        image: ' https://example.com/coke.png ',
        description: ' 冰镇口感更佳 ',
      }),
    ).resolves.toEqual(response);

    expect(
      platformMembershipAccessService.ensureProductQuotaAvailable,
    ).toHaveBeenCalledWith(storeId, prismaService);
    expect(mockedEnsureProductCategory).toHaveBeenCalledWith(prismaService, {
      storeId,
      categoryName: '饮品',
      beforeCreate: expect.any(Function),
    });
    expect(mockedResolveProductCode).toHaveBeenCalledWith(prismaService, {
      storeId,
      code: 'SKU-001',
    });
    // profit = price(5) - costPrice(3) = 2 → 服务端重算，忽略 dto.profit
    expect(mockedCreateProductRecord).toHaveBeenCalledWith(prismaService, {
      storeId,
      categoryId,
      category: '饮品',
      code: resolvedCode,
      name: '可乐',
      price: 500,
      profit: 200,
      costPrice: 300,
      unit: '瓶',
      stock: 10,
      alertThreshold: 3,
      image: 'https://example.com/coke.png',
      description: '冰镇口感更佳',
    });
    expect(mockedBuildProductResponse).toHaveBeenCalledWith(created);
  });

  it('create 复用已有分类时回写库内标准分类名，避免大小写错位', async () => {
    setupCreateMocks();
    mockedEnsureProductCategory.mockResolvedValue({ id: 7, name: 'cola' });

    await service.create(user, {
      storeId: 18,
      category: 'Cola',
      name: '可乐',
      price: 5,
      costPrice: 3,
      unit: '瓶',
    });

    expect(mockedCreateProductRecord).toHaveBeenCalledWith(
      prismaService,
      expect.objectContaining({ category: 'cola', categoryId: 7 }),
    );
  });

  it('create 时服务端按 price 与 costPrice 重算 profit，不受前端影响', async () => {
    const created = createProductRecordFixture();
    const response = createProductResponseFixture({ record: created });
    setupCreateMocks({ created, response });

    // 前端不传 profit，后端自动推导
    await service.create(user, {
      storeId: 18,
      category: '饮品',
      name: '可乐',
      price: 5,
      costPrice: 3,
      unit: '瓶',
    });

    // 入库的 profit 应是 5-3=2（200分）
    expect(mockedCreateProductRecord).toHaveBeenCalledWith(
      prismaService,
      expect.objectContaining({ profit: 200 }),
    );
  });

  it('create 时不传 profit 也能正常创建', async () => {
    const created = createProductRecordFixture();
    const response = createProductResponseFixture({ record: created });
    setupCreateMocks({ created, response });

    await service.create(user, {
      storeId: 18,
      category: '饮品',
      name: '可乐',
      price: 5,
      costPrice: 3,
      unit: '瓶',
    });

    // profit 由服务端重算：5 - 3 = 2
    expect(mockedCreateProductRecord).toHaveBeenCalledWith(
      prismaService,
      expect.objectContaining({ profit: 200 }),
    );
  });

  it('create 时不传 costPrice 则 profit 等于 price', async () => {
    const created = createProductRecordFixture({ costPrice: null });
    const response = createProductResponseFixture({ record: created });
    setupCreateMocks({ created, response });

    await service.create(user, {
      storeId: 18,
      category: '饮品',
      name: '可乐',
      price: 6.5,
      unit: '瓶',
    });

    // 无成本价时 profit = price = 6.5
    expect(mockedCreateProductRecord).toHaveBeenCalledWith(
      prismaService,
      expect.objectContaining({ profit: 650, costPrice: null }),
    );
  });

  it('create 时 costPrice 大于 price 会被 validateDerivedProfit 拦截', async () => {
    setupCreateMocks();

    await expect(
      service.create(user, {
        storeId: 18,
        category: '饮品',
        name: '可乐',
        price: 3,
        costPrice: 5,
        unit: '瓶',
      }),
    ).rejects.toThrow('每单利润必须大于 0');

    expect(mockedCreateProductRecord).not.toHaveBeenCalled();
  });

  it('create 的领域前置校验失败时不会继续调用 query', async () => {
    setupCreateMocks({
      quotaError: new ForbiddenException(
        '当前会员套餐最多可录入 3 个商品，请升级会员后继续添加',
      ),
    });

    await expect(
      service.create(user, {
        storeId: 18,
        category: '饮品',
        code: 'SKU-001',
        name: '可乐',
        price: 5,
        costPrice: 3,
        unit: '瓶',
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);

    expect(mockedEnsureProductCategory).not.toHaveBeenCalled();
    expect(mockedResolveProductCode).not.toHaveBeenCalled();
    expect(mockedCreateProductRecord).not.toHaveBeenCalled();
  });

  it('create 隐式新建分类超出分类额度时阻断并回滚', async () => {
    setupCreateMocks();
    platformMembershipAccessService.ensureCategoryQuotaAvailable.mockRejectedValue(
      new ForbiddenException(
        '当前会员套餐最多可创建 20 个商品分类，请升级会员后继续添加',
      ),
    );
    mockedEnsureProductCategory.mockImplementation(async (_prisma, params) => {
      await params.beforeCreate?.();
      return { id: 7, name: '新分类' };
    });

    await expect(
      service.create(user, {
        storeId: 18,
        category: '新分类',
        name: '可乐',
        price: 5,
        costPrice: 3,
        unit: '瓶',
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);

    expect(
      platformMembershipAccessService.ensureCategoryQuotaAvailable,
    ).toHaveBeenCalledWith(18, prismaService);
    expect(mockedCreateProductRecord).not.toHaveBeenCalled();
  });

  it('update 会只编排查找、权限、domain、query 和 mapper', async () => {
    const updated = createProductRecordFixture({
      code: 'SKU-002',
      category: '汽水',
      name: '雪碧',
      image: null,
      description: null,
    });
    const response = createProductResponseFixture({
      record: updated,
      overrides: { costPrice: undefined },
    });
    const { categoryId, nextCode } = setupUpdateMocks({
      updated,
      response,
    });

    await expect(
      service.update(user, 11, {
        name: ' 雪碧 ',
        category: ' 汽水 ',
        code: ' SKU-002 ',
        image: '',
        description: '',
      }),
    ).resolves.toEqual(response);

    expect(mockedFindProductScalarById).toHaveBeenCalledWith(prismaService, 11);
    expect(commerceAccessService.ensureCanAccessStore).toHaveBeenCalledWith(
      user,
      18,
      'goods:update',
      '无权操作该门店商品',
    );
    expect(mockedEnsureUniqueProductCode).toHaveBeenCalledWith(prismaService, {
      storeId: 18,
      code: nextCode,
      excludeId: 11,
    });
    expect(mockedEnsureProductCategory).toHaveBeenCalledWith(prismaService, {
      storeId: 18,
      categoryName: '汽水',
      beforeCreate: expect.any(Function),
    });
    expect(mockedUpdateProductRecord).toHaveBeenCalledWith(prismaService, 11, {
      name: '雪碧',
      category: '汽水',
      categoryId,
      code: nextCode,
      image: null,
      description: null,
      // profit 由服务端重算：price(500分) - costPrice(300分) = 200分
      profit: 200,
    });
    expect(mockedBuildProductResponse).toHaveBeenCalledWith(updated);
  });

  it('update 隐式新建分类超出分类额度时阻断更新', async () => {
    setupUpdateMocks({ categoryId: 9 });
    platformMembershipAccessService.ensureCategoryQuotaAvailable.mockRejectedValue(
      new ForbiddenException(
        '当前会员套餐最多可创建 20 个商品分类，请升级会员后继续添加',
      ),
    );
    mockedEnsureProductCategory.mockImplementation(async (_prisma, params) => {
      await params.beforeCreate?.();
      return { id: 9, name: '新分类' };
    });

    await expect(
      service.update(user, 11, { category: '新分类' }),
    ).rejects.toBeInstanceOf(ForbiddenException);

    expect(
      platformMembershipAccessService.ensureCategoryQuotaAvailable,
    ).toHaveBeenCalledWith(18, prismaService);
    expect(mockedUpdateProductRecord).not.toHaveBeenCalled();
  });

  it('update 只改 price 时 profit 联动重算', async () => {
    const current = createProductRecordFixture({
      price: 500,
      costPrice: 300,
      profit: 200,
    });
    setupUpdateMocks({ current });

    await service.update(user, 11, { price: 8 });

    // profit = 8 - 3 = 5 → 500分
    expect(mockedUpdateProductRecord).toHaveBeenCalledWith(
      prismaService,
      11,
      expect.objectContaining({ price: 800, profit: 500 }),
    );
  });

  it('update 只改 costPrice 时 profit 联动重算', async () => {
    const current = createProductRecordFixture({
      price: 500,
      costPrice: 300,
      profit: 200,
    });
    setupUpdateMocks({ current });

    await service.update(user, 11, { costPrice: 2 });

    // profit = 5 - 2 = 3 → 300分
    expect(mockedUpdateProductRecord).toHaveBeenCalledWith(
      prismaService,
      11,
      expect.objectContaining({ costPrice: 200, profit: 300 }),
    );
  });

  it('update 将 costPrice 显式置空时清空成本价并把 profit 重算为售价', async () => {
    const current = createProductRecordFixture({
      price: 500,
      costPrice: 300,
      profit: 200,
    });
    setupUpdateMocks({ current });

    await service.update(user, 11, { costPrice: null });

    expect(mockedUpdateProductRecord).toHaveBeenCalledWith(
      prismaService,
      11,
      expect.objectContaining({ costPrice: null, profit: 500 }),
    );
  });

  it('update 复用已有分类时回写库内标准分类名', async () => {
    setupUpdateMocks();
    mockedEnsureProductCategory.mockResolvedValue({ id: 9, name: 'soda' });

    await service.update(user, 11, { category: 'Soda' });

    expect(mockedUpdateProductRecord).toHaveBeenCalledWith(
      prismaService,
      11,
      expect.objectContaining({ category: 'soda', categoryId: 9 }),
    );
  });

  it('update 同时改 price 与 costPrice 时 profit 正确重算', async () => {
    const current = createProductRecordFixture({
      price: 500,
      costPrice: 300,
      profit: 200,
    });
    setupUpdateMocks({ current });

    await service.update(user, 11, { price: 10, costPrice: 6 });

    // profit = 10 - 6 = 4 → 400分
    expect(mockedUpdateProductRecord).toHaveBeenCalledWith(
      prismaService,
      11,
      expect.objectContaining({ price: 1000, costPrice: 600, profit: 400 }),
    );
  });

  it('update 时 profit 由服务端按 price 与 costPrice 重算，客户端无法单独修改 profit', async () => {
    const current = createProductRecordFixture({
      price: 500,
      costPrice: 300,
      profit: 200,
    });
    setupUpdateMocks({ current });

    // 只改 price，profit 联动重算
    await service.update(user, 11, { price: 8 });

    // profit 仍 = price(800分) - costPrice(300分) = 500分
    expect(mockedUpdateProductRecord).toHaveBeenCalledWith(
      prismaService,
      11,
      expect.objectContaining({ profit: 500 }),
    );
  });

  it('update 时 costPrice 改为大于 price 会被 validateDerivedProfit 拦截', async () => {
    const current = createProductRecordFixture({
      price: 500,
      costPrice: 300,
      profit: 200,
    });
    setupUpdateMocks({ current });

    await expect(service.update(user, 11, { costPrice: 6 })).rejects.toThrow(
      '每单利润必须大于 0',
    );

    expect(mockedUpdateProductRecord).not.toHaveBeenCalled();
  });

  it('存量商品成本价不小于售价时，仅改名不会被利润校验阻断', async () => {
    const current = createProductRecordFixture({
      price: 500,
      costPrice: 600,
      profit: -100,
    });
    setupUpdateMocks({ current });

    await expect(
      service.update(user, 11, { name: '仅改名' }),
    ).resolves.toBeDefined();
    expect(mockedUpdateProductRecord).toHaveBeenCalledWith(
      prismaService,
      11,
      expect.objectContaining({ name: '仅改名' }),
    );
  });

  it('remove 会只编排访问校验和删除动作', async () => {
    const { product } = setupRemoveMocks();

    await expect(service.remove(user, 11)).resolves.toBeUndefined();

    expect(mockedFindProductStore).toHaveBeenCalledWith(prismaService, 11);
    expect(commerceAccessService.ensureCanAccessStore).toHaveBeenCalledWith(
      user,
      product.storeId,
      'goods:delete',
      '无权删除该门店商品',
    );
    expect(mockedDeleteProductRecord).toHaveBeenCalledWith(
      prismaService,
      product.id,
    );
  });

  it('删除时菜单清理失败会整体失败且不误清缓存', async () => {
    setupRemoveMocks();
    syncServiceMock.cleanup.mockRejectedValueOnce(new Error('cleanup failed'));

    await expect(service.remove(user, 11)).rejects.toThrow('cleanup failed');
    expect(syncServiceMock.invalidateCache).not.toHaveBeenCalled();
  });

  it('商品不存在或金额非法时会在 service 层直接失败', async () => {
    mockedFindProductById.mockResolvedValue(null);
    commerceAccessService.resolveSingleStoreId.mockResolvedValue(18);
    platformMembershipAccessService.ensureProductQuotaAvailable.mockResolvedValue(
      undefined,
    );

    await expect(service.detail(user, 404)).rejects.toThrow(
      new NotFoundException('商品不存在'),
    );

    await expect(
      service.create(user, {
        storeId: 18,
        category: '饮品',
        name: '可乐',
        price: 0,
        unit: '瓶',
      }),
    ).rejects.toThrow(new BadRequestException('售价必须大于 0'));
  });

  /*
   * 规格重建会漂移 specGroup/option 的 ID，create/update 的返回值里带的是落库前的快照，
   * 必须重查一次才能回给前端正确的 ID。
   */
  it('update 在规格发生变更时会重查商品返回最新规格', async () => {
    const { response } = setupUpdateMocks();
    commerceAccessService.ensureCanAccessStore.mockResolvedValue(undefined);
    syncServiceMock.syncSpecifications.mockResolvedValue(true);
    mockedFindProductById.mockResolvedValue(
      createProductRecordFixture({ code: 'SKU-002' }),
    );

    await expect(service.update(user, 11, { specGroups: [] })).resolves.toEqual(
      response,
    );

    // 前置校验走标量快照；规格变更后仍需一次完整查询拿最新规格 ID
    expect(mockedFindProductScalarById).toHaveBeenCalledTimes(1);
    expect(mockedFindProductById).toHaveBeenCalledTimes(1);
  });

  /*
   * 规格未变更时 update 的返回值已按 productSelect 带上规格快照，
   * 再查一次纯属浪费（还带着三层嵌套 join）。
   */
  it('update 在规格未变更时跳过刷新查询', async () => {
    const { response } = setupUpdateMocks();
    commerceAccessService.ensureCanAccessStore.mockResolvedValue(undefined);
    syncServiceMock.syncSpecifications.mockResolvedValue(false);

    await expect(service.update(user, 11, { specGroups: [] })).resolves.toEqual(
      response,
    );

    expect(mockedFindProductScalarById).toHaveBeenCalledTimes(1);
    expect(mockedFindProductById).not.toHaveBeenCalled();
  });

  /*
   * P1-3 回归：扫码菜单同步失败时整个更新必须失败（事务回滚），
   * 不能再出现「商品已改价、顾客侧仍旧」却返回成功的情况。
   */
  it('update 在菜单同步失败时整体失败，不返回成功响应', async () => {
    setupUpdateMocks();
    commerceAccessService.ensureCanAccessStore.mockResolvedValue(undefined);
    syncServiceMock.syncProduct.mockRejectedValue(
      new Error('menu sync failed'),
    );

    await expect(service.update(user, 11, { name: '新名称' })).rejects.toThrow(
      'menu sync failed',
    );

    // 事务由调用方开启，缓存失效只能在提交后执行
    expect(syncServiceMock.invalidateCache).not.toHaveBeenCalled();
  });

  /*
   * P1-1 回归：商品编辑不再写 stock（库存只能走带盘点流水的调整入口）。
   */
  it('update 不把 stock 写进商品更新数据', async () => {
    setupUpdateMocks();
    commerceAccessService.ensureCanAccessStore.mockResolvedValue(undefined);

    await service.update(user, 11, { name: '新名称' });

    expect(mockedUpdateProductRecord).toHaveBeenCalledWith(
      prismaService,
      11,
      expect.not.objectContaining({ stock: expect.anything() }),
    );
  });
});
