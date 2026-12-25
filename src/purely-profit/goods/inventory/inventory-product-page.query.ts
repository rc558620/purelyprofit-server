import { Prisma } from '@prisma/client';
import type { PrismaService } from '../../../prisma/prisma.service';
import { buildContainsPattern } from '../../../shared/like.utils';
import { buildInventoryProductCursorSql } from './inventory-products.cursor';
import type { InventoryProductCursor } from './inventory-products.cursor';
import type {
  InventoryProductListQueryInput,
  InventoryProductPageResult,
  InventoryProductRecord,
} from './inventory.types';

/** raw 查询行：商品行 + 窗口函数算出的筛选后总数 */
type InventoryProductPageRow = InventoryProductRecord & { totalCount: number };

export interface InventoryProductPageParams {
  storeId: number;
  query: InventoryProductListQueryInput;
  skip: number;
  take: number;
  /** 游标：非空时走游标路径（skip 被忽略，take 由调用方按 limit+1 传入） */
  cursor?: InventoryProductCursor | null;
}

/**
 * 预警筛选下推：口径与 inventory.domain.matchesInventoryFilters 严格一致
 * （alertLevel 优先于 alertOnly；danger stock<=0；warning 0<stock<=阈值；
 * normal stock>阈值；alertOnly stock<=阈值 且含 danger）。
 * Prisma 无法表达 stock 与 alert_threshold 的跨字段比较，故用 raw SQL 片段。
 */
function buildAlertFilter(query: InventoryProductListQueryInput): Prisma.Sql {
  if (query.alertLevel === 'danger') {
    return Prisma.sql`AND stock <= 0`;
  }
  if (query.alertLevel === 'warning') {
    return Prisma.sql`AND stock > 0 AND stock <= alert_threshold`;
  }
  if (query.alertLevel === 'normal') {
    return Prisma.sql`AND stock > alert_threshold`;
  }
  if (query.alertOnly) {
    return Prisma.sql`AND stock <= alert_threshold`;
  }
  return Prisma.empty;
}

/**
 * 排序下推：口径与 inventory.domain.sortInventoryProducts 严格一致，
 * id 作为末级 tiebreak 保证分页稳定（原先分页 findMany 无 orderBy，
 * 跨页可能重复或遗漏）。
 *
 * sortBy=name 不走这里：domain 用 localeCompare('zh-CN') 拼音序，
 * PG 默认 collation 是码点序，下推会改变用户可见顺序，由 service 保留内存路径。
 */
function buildOrderByClause(
  sortBy: InventoryProductListQueryInput['sortBy'],
): Prisma.Sql {
  switch (sortBy) {
    case 'stock_asc':
      return Prisma.sql`ORDER BY stock ASC, id ASC`;
    case 'stock_desc':
      return Prisma.sql`ORDER BY stock DESC, id ASC`;
    case 'alert':
    default:
      return Prisma.sql`ORDER BY
        CASE
          WHEN stock <= 0 THEN 0
          WHEN stock <= alert_threshold THEN 1
          ELSE 2
        END ASC,
        stock ASC,
        id ASC`;
  }
}

/** 商品列表输出列：offset / 游标两条路径共用，避免列清单漂移 */
const INVENTORY_PRODUCT_COLUMNS = Prisma.sql`
  id,
  name,
  category,
  code,
  price,
  profit,
  cost_price AS "costPrice",
  unit,
  stock,
  alert_threshold AS "alertThreshold",
  image,
  created_at AS "createdAt",
  updated_at AS "updatedAt"
`;

/** 门店 + 在售 + 分类 + 关键字 + 预警级别筛选条件：列表、总数、游标路径共用同一份口径 */
function buildInventoryProductWhereSql(
  storeId: number,
  query: InventoryProductListQueryInput,
): Prisma.Sql {
  // 通配符统一走 shared/like.utils：关键词里的 % / _ / \ 必须当字面量处理
  const keywordPattern = buildContainsPattern(query.keyword?.trim());
  const category = query.category ?? null;
  const alertFilter = buildAlertFilter(query);

  return Prisma.sql`WHERE store_id = ${storeId}
      AND deleted_at IS NULL
      AND is_active = true
      AND (${category}::text IS NULL OR category = ${category})
      AND (
        ${keywordPattern}::text IS NULL
        OR name ILIKE ${keywordPattern} ESCAPE '\\'
        OR code ILIKE ${keywordPattern} ESCAPE '\\'
      )
      ${alertFilter}`;
}

/**
 * 库存商品分页：筛选 / 排序 / 总数 / LIMIT 全部在库内完成。
 *
 * offset 路径（兼容期）：单趟窗口计数 + LIMIT/OFFSET；
 * 游标路径：游标条件必须与 ORDER BY 排序链逐级对应，不能用窗口计数
 * （COUNT(*) OVER() 会连游标条件一起统计，total 会随翻页变小），
 * 改为并行两趟：列表带游标条件，总数只带筛选条件。
 */
export async function queryInventoryProductPage(
  prisma: PrismaService,
  params: InventoryProductPageParams,
): Promise<Required<InventoryProductPageResult>> {
  const { storeId, query, skip, take, cursor } = params;
  const whereSql = buildInventoryProductWhereSql(storeId, query);
  const orderByClause = buildOrderByClause(query.sortBy);

  if (cursor) {
    const cursorSql = buildInventoryProductCursorSql(cursor);
    const [items, totalRows] = await Promise.all([
      prisma.$queryRaw<InventoryProductRecord[]>`
        SELECT ${INVENTORY_PRODUCT_COLUMNS}
        FROM products
        ${whereSql}
        ${cursorSql}
        ${orderByClause}
        LIMIT ${take}
      `,
      prisma.$queryRaw<Array<{ total: number }>>`
        SELECT COUNT(*)::int AS "total"
        FROM products
        ${whereSql}
      `,
    ]);

    return { items, total: totalRows[0]?.total ?? 0 };
  }

  const rows = await prisma.$queryRaw<InventoryProductPageRow[]>`
    SELECT
      ${INVENTORY_PRODUCT_COLUMNS},
      COUNT(*) OVER()::int AS "totalCount"
    FROM products
    ${whereSql}
    ${orderByClause}
    LIMIT ${take} OFFSET ${skip}
  `;

  return {
    items: rows.map(({ totalCount: _totalCount, ...product }) => product),
    total: rows[0]?.totalCount ?? 0,
  };
}
