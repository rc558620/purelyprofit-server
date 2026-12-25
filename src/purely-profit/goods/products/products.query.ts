import { ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../../../prisma/prisma.service';
import type {
  ProductCategoryRecord,
  ProductCreateInput,
  ProductListQueryInput,
  ProductPageResult,
  ProductRecord,
  ProductScalarRecord,
  ProductStoreRecord,
  ProductUpdateInput,
} from './products.types';

/** 统一商品查询字段（含规格宿主）；导出供单测直接引用，避免期望快照过时 */
export const productSelect = {
  id: true,
  storeId: true,
  name: true,
  category: true,
  code: true,
  price: true,
  profit: true,
  costPrice: true,
  unit: true,
  stock: true,
  alertThreshold: true,
  image: true,
  description: true,
  isActive: true,
  createdAt: true,
  updatedAt: true,
  scanOrderingMenuProducts: {
    where: { deletedAt: null },
    orderBy: { id: 'asc' },
    select: {
      id: true,
      isActive: true,
      deletedAt: true,
      specGroups: {
        orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
        select: {
          id: true,
          name: true,
          selectionType: true,
          minSelections: true,
          maxSelections: true,
          sortOrder: true,
          options: {
            orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
            select: {
              id: true,
              name: true,
              extraPrice: true,
              isDefault: true,
              isActive: true,
            },
          },
        },
      },
    },
  },
} satisfies Prisma.ProductSelect;

/** 写路径前置校验专用：只取标量，不带三层规格关系 */
export const productScalarSelect = {
  id: true,
  storeId: true,
  name: true,
  category: true,
  code: true,
  price: true,
  costPrice: true,
  image: true,
} satisfies Prisma.ProductSelect;

function buildProductListWhere(
  storeId: number,
  query: ProductListQueryInput,
): Prisma.ProductWhereInput {
  return {
    storeId,
    deletedAt: null,
    ...(query.categoryId !== undefined
      ? { categoryId: query.categoryId }
      : query.category
        ? { category: query.category }
        : {}),
    ...(query.isActive !== undefined ? { isActive: query.isActive } : {}),
    ...(query.keyword
      ? {
          OR: [
            {
              name: { contains: query.keyword, mode: 'insensitive' as const },
            },
            {
              code: { contains: query.keyword, mode: 'insensitive' as const },
            },
          ],
        }
      : {}),
  };
}

export function resolveProductOrderBy(
  sortBy?: ProductListQueryInput['sortBy'],
) {
  switch (sortBy) {
    case 'name':
      return [{ name: 'asc' as const }, { id: 'desc' as const }];
    case 'price_asc':
      return [{ price: 'asc' as const }, { id: 'desc' as const }];
    case 'price_desc':
      return [{ price: 'desc' as const }, { id: 'desc' as const }];
    case 'profit_desc':
      return [{ profit: 'desc' as const }, { id: 'desc' as const }];
    case 'createdAt':
    default:
      return [{ createdAt: 'desc' as const }, { id: 'desc' as const }];
  }
}

export async function queryProductPage(
  prisma: PrismaService,
  params: {
    storeId: number;
    query: ProductListQueryInput;
    skip: number;
    take: number;
  },
): Promise<ProductPageResult> {
  const where = buildProductListWhere(params.storeId, params.query);
  const [items, total] = await Promise.all([
    prisma.product.findMany({
      where,
      orderBy: resolveProductOrderBy(params.query.sortBy),
      skip: params.skip,
      take: params.take,
      select: productSelect,
    }),
    prisma.product.count({ where }),
  ]);

  return {
    items,
    total,
  };
}

/**
 * 一次性查询门店全量商品（不分页，固定按「最新录入」排序）。
 *
 * 供点单/录单等「选择器」场景使用：这类场景需要在本地做全量搜索与分类筛选，
 * 若走分页接口需要 ceil(total / pageSize) 次请求（1000 商品 ≈ 100 次）；
 * 这里用轻量全量接口，单次返回，字段与分页接口保持一致（复用 productSelect）。
 */
export async function queryAllProducts(
  prisma: PrismaService,
  params: { storeId: number },
): Promise<ProductRecord[]> {
  return prisma.product.findMany({
    where: { storeId: params.storeId, deletedAt: null },
    orderBy: resolveProductOrderBy('createdAt'),
    select: productSelect,
  });
}

export async function findProductById(
  prisma: PrismaService,
  productId: number,
): Promise<ProductRecord | null> {
  // 软删除商品对所有读路径不可见：详情 / 更新 / 扫码上架都必须命中未删除行
  return prisma.product.findFirst({
    where: { id: productId, deletedAt: null },
    select: productSelect,
  });
}

/**
 * 写路径前置校验：只取标量快照，跳过规格组与选项三层关系取数。
 * 与 findProductById 口径一致：按主键查询且过滤已软删除商品。
 */
export async function findProductScalarById(
  prisma: PrismaService,
  productId: number,
): Promise<ProductScalarRecord | null> {
  return prisma.product.findFirst({
    where: { id: productId, deletedAt: null },
    select: productScalarSelect,
  });
}

export async function findProductStore(
  prisma: PrismaService,
  productId: number,
): Promise<ProductStoreRecord | null> {
  return prisma.product.findFirst({
    where: { id: productId, deletedAt: null },
    select: {
      id: true,
      storeId: true,
    },
  });
}

export async function findProductCategoryByName(
  prisma: PrismaService | Prisma.TransactionClient,
  storeId: number,
  name: string,
): Promise<ProductCategoryRecord | null> {
  return prisma.productCategory.findFirst({
    where: {
      storeId,
      name,
      deletedAt: null,
    },
    select: {
      id: true,
      name: true,
    },
  });
}

export async function createProductCategory(
  prisma: PrismaService,
  storeId: number,
  name: string,
): Promise<ProductCategoryRecord> {
  return prisma.productCategory.create({
    data: {
      storeId,
      name,
    },
    select: {
      id: true,
      name: true,
    },
  });
}

export async function findProductCodeConflict(
  prisma: PrismaService | Prisma.TransactionClient,
  params: {
    storeId: number;
    code: string;
    excludeId?: number;
  },
): Promise<{ id: number } | null> {
  return prisma.product.findFirst({
    where: {
      storeId: params.storeId,
      code: params.code,
      deletedAt: null,
      ...(params.excludeId !== undefined
        ? { id: { not: params.excludeId } }
        : {}),
    },
    select: {
      id: true,
    },
  });
}

/**
 * 商品写路径的统一异常翻译：编号唯一约束冲突（P2002）转成中文业务冲突，
 * 其余异常原样抛出交给全局过滤器。
 *
 * products 上唯一的业务唯一约束是 uq_products_store_code_active，
 * 所以这里的 P2002 只可能是「同门店未删除商品编号重复」。
 */
function rethrowProductWriteError(error: unknown): never {
  if (
    error instanceof Error &&
    'code' in error &&
    (error as { code: string }).code === 'P2002'
  ) {
    throw new ConflictException('商品编号已存在，请重试');
  }
  throw error;
}

export async function createProductRecord(
  prisma: PrismaService | Prisma.TransactionClient,
  data: ProductCreateInput,
): Promise<ProductRecord> {
  try {
    return await prisma.product.create({
      data,
      select: productSelect,
    });
  } catch (error: unknown) {
    return rethrowProductWriteError(error);
  }
}

export async function updateProductRecord(
  prisma: PrismaService | Prisma.TransactionClient,
  productId: number,
  data: ProductUpdateInput,
): Promise<ProductRecord> {
  try {
    return await prisma.product.update({
      where: { id: productId },
      data,
      select: productSelect,
    });
  } catch (error: unknown) {
    return rethrowProductWriteError(error);
  }
}

export async function deleteProductRecord(
  prisma: PrismaService | Prisma.TransactionClient,
  productId: number,
): Promise<void> {
  try {
    // 软删除：更新 deletedAt 字段而非物理删除
    await prisma.product.update({
      where: { id: productId },
      data: { deletedAt: new Date() },
    });
  } catch (error: unknown) {
    // P2025: 记录不存在（并发删除场景），静默处理
    if (
      error instanceof Error &&
      'code' in error &&
      (error as { code: string }).code === 'P2025'
    ) {
      return;
    }
    throw error;
  }
}
