// sortBy=name 的内存分页路径：中文拼音序无法下推 PG，全量排序后按游标 / offset 切片
import type { PrismaService } from '../../../prisma/prisma.service';
import {
  matchesInventoryFilters,
  sortInventoryProducts,
} from './inventory.domain';
import { filterInventoryProductsAfterCursor } from './inventory-products.cursor';
import type { InventoryProductPaging } from './inventory-products.cursor';
import { queryInventoryProducts } from './inventory.query';
import type {
  InventoryProductListQueryInput,
  InventoryProductPageResult,
} from './inventory.types';

/**
 * 复用 domain 的中文排序口径（localeCompare('zh-CN') + id 兜底）全量排序后切片。
 *
 * 游标路径：先用同一比较器过滤到游标之后的行，再切片（skip 仅在 offset 兼容路径生效），
 * 保证「排序」与「游标边界」严格一致，翻页不重不漏。
 */
export async function queryInventoryProductsByNamePage(
  prisma: PrismaService,
  storeId: number,
  query: InventoryProductListQueryInput,
  paging: {
    skip: number;
    take: number;
    cursor: InventoryProductPaging['cursor'];
  },
): Promise<Required<InventoryProductPageResult>> {
  const result = await queryInventoryProducts(prisma, storeId, query);
  const sorted = sortInventoryProducts(
    result.items.filter((product) => matchesInventoryFilters(product, query)),
    'name',
  );
  const afterCursor = filterInventoryProductsAfterCursor(sorted, paging.cursor);
  const skip = paging.cursor ? 0 : paging.skip;

  return {
    items: afterCursor.slice(skip, skip + paging.take),
    total: sorted.length,
  };
}
