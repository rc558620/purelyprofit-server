// 非餐饮空间套餐配置可选项：本店可售商品（服务端搜索/游标分页 + 规格组）、提成服务、空间类型与可用空间提示
import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import { Money } from '../../shared/money.utils';
import { resolveAvailableStockMap } from '../goods/inventory/inventory-stock.query';
import type {
  SpacePackageOptionsQueryDto,
  SpacePackageOptionsResponseDto,
} from './dto/marketing-product-space-package.dto';

const OPTIONS_DEFAULT_LIMIT = 100;
const OPTIONS_MAX_LIMIT = 200;

interface OptionSpecOptionRow {
  id: number;
  name: string;
  extraPrice: number;
  isDefault: boolean;
  isActive: boolean;
}

interface OptionSpecGroupRow {
  id: number;
  name: string;
  selectionType: string;
  minSelections: number;
  maxSelections: number | null;
  sortOrder: number;
  options: OptionSpecOptionRow[];
}

interface OptionProductRow {
  id: number;
  name: string;
  category: string;
  unit: string;
  image: string | null;
  price: number;
  stock: number;
  scanOrderingMenuProducts: Array<{ specGroups: OptionSpecGroupRow[] }>;
}

interface OptionSpaceRow {
  id: number;
  typeId: number;
}

interface OptionQueryInput {
  storeId: number;
  keyword?: string;
  categoryName?: string;
  limit: number;
  cursor?: number;
}

const buildProductWhere = (
  storeId: number,
  keyword: string | undefined,
  categoryName: string | undefined,
): Prisma.ProductWhereInput => ({
  storeId,
  deletedAt: null,
  isActive: true,
  ...(categoryName ? { category: categoryName } : {}),
  ...(keyword
    ? {
        OR: [
          { name: { contains: keyword, mode: 'insensitive' as const } },
          { code: { contains: keyword, mode: 'insensitive' as const } },
        ],
      }
    : {}),
});

const findOptionProducts = (
  prisma: PrismaService,
  where: Prisma.ProductWhereInput,
  page: { limit: number; cursor: number | undefined },
): Promise<OptionProductRow[]> =>
  prisma.product.findMany({
    where,
    select: {
      id: true,
      name: true,
      category: true,
      unit: true,
      image: true,
      price: true,
      stock: true,
      scanOrderingMenuProducts: {
        where: { deletedAt: null },
        orderBy: { id: 'asc' },
        take: 1,
        select: {
          specGroups: {
            where: { isActive: true },
            orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
            select: {
              id: true,
              name: true,
              selectionType: true,
              minSelections: true,
              maxSelections: true,
              sortOrder: true,
              options: {
                where: { isActive: true },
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
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: page.limit + 1,
    ...(page.cursor ? { cursor: { id: page.cursor }, skip: 1 } : {}),
  });

const loadOptionRows = (prisma: PrismaService, input: OptionQueryInput) => {
  const productWhere = buildProductWhere(
    input.storeId,
    input.keyword,
    input.categoryName,
  );
  return Promise.all([
    findOptionProducts(prisma, productWhere, {
      limit: input.limit,
      cursor: input.cursor,
    }),
    prisma.commissionService.findMany({
      where: { storeId: input.storeId, enabled: true, deletedAt: null },
      select: { id: true, name: true },
      orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
    }),
    prisma.spaceType.findMany({
      where: { storeId: input.storeId },
      select: { id: true, name: true },
      orderBy: [{ id: 'asc' }],
    }),
    prisma.space.findMany({
      where: { storeId: input.storeId, deletedAt: null },
      select: { id: true, typeId: true },
    }),
  ]);
};

const mapOptionSpecGroup = (group: OptionSpecGroupRow) => ({
  id: String(group.id),
  name: group.name,
  selectMode:
    group.selectionType === 'multiple'
      ? ('multi' as const)
      : ('single' as const),
  minSelect: group.minSelections,
  maxSelect: group.maxSelections,
  sort: group.sortOrder,
  options: group.options.map((option) => ({
    id: String(option.id),
    name: option.name,
    priceDelta: Money.fromDbCents(option.extraPrice).toOutputYuan(),
    isDefault: option.isDefault,
    isActive: option.isActive,
  })),
});

const mapOptionProduct = (
  product: OptionProductRow,
  availableStock: number,
) => ({
  id: String(product.id),
  name: product.name,
  categoryName: product.category,
  unit: product.unit,
  ...(product.image ? { image: product.image } : {}),
  priceFen: product.price,
  stock: product.stock,
  availableStock,
  specGroups: (product.scanOrderingMenuProducts?.[0]?.specGroups ?? []).map(
    mapOptionSpecGroup,
  ),
});

const countSpacesByType = (spaces: OptionSpaceRow[]): Map<number, number> => {
  const counts = new Map<number, number>();
  for (const space of spaces) {
    counts.set(space.typeId, (counts.get(space.typeId) ?? 0) + 1);
  }
  return counts;
};

/** 配置可选项查询与响应映射（不写库） */
export const loadSpacePackageOptions = async (
  prisma: PrismaService,
  storeId: number,
  query: SpacePackageOptionsQueryDto,
): Promise<SpacePackageOptionsResponseDto> => {
  const keyword = query.keyword?.trim();
  const categoryName = query.categoryName?.trim();
  const limit = Math.min(
    OPTIONS_MAX_LIMIT,
    Math.max(1, Math.trunc(query.limit ?? OPTIONS_DEFAULT_LIMIT)),
  );
  const [productRows, commissionServices, spaceTypes, spaces] =
    await loadOptionRows(prisma, {
      storeId,
      keyword,
      categoryName,
      limit,
      cursor: query.cursor,
    });
  const hasMore = productRows.length > limit;
  const products = hasMore ? productRows.slice(0, limit) : productRows;
  // 保存按「可用库存」校验（物理库存 − 客存冻结 − 扫码预留），配置页必须展示同一口径
  const availableStockMap =
    products.length > 0
      ? await resolveAvailableStockMap(prisma, storeId, products)
      : new Map<number, number>();
  const spaceCountByType = countSpacesByType(spaces);
  const hasAvailableSpace = spaces.length > 0;
  return {
    products: products.map((product) =>
      mapOptionProduct(
        product,
        availableStockMap.get(product.id) ?? product.stock,
      ),
    ),
    commissionServices: commissionServices.map((service) => ({
      id: String(service.id),
      name: service.name,
    })),
    spaceTypes: spaceTypes.map((type) => ({
      id: String(type.id),
      name: type.name,
      spaceCount: spaceCountByType.get(type.id) ?? 0,
    })),
    hasAvailableSpace,
    ...(hasAvailableSpace
      ? {}
      : {
          unavailableReason:
            '当前门店尚未配置可用空间，请先在空间管理中添加空间，再配置并上架团购套餐',
        }),
    nextCursor: hasMore ? String(products[products.length - 1].id) : null,
  };
};
