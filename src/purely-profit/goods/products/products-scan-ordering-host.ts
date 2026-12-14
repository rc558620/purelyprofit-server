// 扫码菜单商品「宿主」与菜单分类：规格同步所需的公共读写能力（无状态，client 由调用方注入）
import { NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../../../prisma/prisma.service';

/** 事务内与事务外共用的 Prisma 客户端 */
export type ScanOrderingDbClient = PrismaService | Prisma.TransactionClient;

/**
 * 查找商品已挂载的扫码菜单商品（规格宿主）；不存在返回 null，绝不创建。
 *
 * `orderBy: { id: 'asc' }` 必须与读侧（`products.query.ts` 取 `[0]`）口径一致：
 * 唯一索引 `uq_scan_ordering_menu_product_store_product_active` 保证了
 * 「同门店 + 同商品」最多只有一条未删除宿主，所以当前不会取错；
 * 这里显式排序是为了不依赖约束——一旦约束放宽或出现历史脏数据，
 * 写侧与读侧仍会指向同一条记录，避免规格写到非预期宿主上（风险 #6）。
 */
export const findMenuProduct = async (
  client: ScanOrderingDbClient,
  storeId: number,
  productId: number,
): Promise<{ id: number } | null> =>
  client.scanOrderingMenuProduct.findFirst({
    where: { storeId, productId, deletedAt: null },
    orderBy: { id: 'asc' },
    select: { id: true },
  });

/**
 * 解析（必要时创建）门店下的扫码菜单分类。
 *
 * 同名分类直接复用；名称为空时落为「默认分类」，排序号接在现有最大 sortOrder 之后。
 */
export const resolveMenuCategory = async (
  client: ScanOrderingDbClient,
  storeId: number,
  name: string,
): Promise<{ id: number }> => {
  const normalized = name.trim();
  const existing = await client.scanOrderingMenuCategory.findFirst({
    where: { storeId, name: normalized, deletedAt: null },
    select: { id: true },
  });
  if (existing) return existing;
  const last = await client.scanOrderingMenuCategory.findFirst({
    where: { storeId, deletedAt: null },
    orderBy: [{ sortOrder: 'desc' }, { id: 'desc' }],
    select: { sortOrder: true },
  });
  return client.scanOrderingMenuCategory.create({
    data: {
      storeId,
      name: normalized || '默认分类',
      sortOrder: (last?.sortOrder ?? -1) + 1,
    },
    select: { id: true },
  });
};

/**
 * 创建「幽灵宿主」：仅作规格容器存在的扫码菜单商品（isActive=false）。
 * 非餐饮门店不会上架扫码点餐，该记录只承载 specGroups；
 * scanOrderingEnabled 判定要求 isActive=true，因此它不会让商品误显示为已上架。
 */
export const createGhostMenuProduct = async (
  client: ScanOrderingDbClient,
  storeId: number,
  productId: number,
): Promise<{ id: number }> => {
  const product = await client.product.findUnique({
    where: { id: productId },
    select: { name: true, category: true, image: true, price: true },
  });
  if (!product) throw new NotFoundException('商品不存在');
  const category = await resolveMenuCategory(client, storeId, product.category);
  return client.scanOrderingMenuProduct.create({
    data: {
      storeId,
      productId,
      categoryId: category.id,
      name: product.name,
      imageUrl: product.image,
      basePrice: product.price,
      isActive: false,
    },
    select: { id: true },
  });
};
