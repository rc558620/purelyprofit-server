// 库存商品列表游标分页：排序链 (sortBy, 排序键, id) 的编解码与游标条件构造（纯函数，不持有 IO 依赖）
import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  CURSOR_INVALID_MESSAGE,
  decodeCursor,
  encodeCursor,
} from '../../../shared/cursor-pagination.utils';
import { resolvePagination } from '../../commerce/commerce.utils';
import type { InventoryStockSortValue } from '../../commerce/commerce.utils';
import { compareInventoryProductName } from './inventory.domain';
import type { InventoryProductListQueryInput } from './inventory.types';

/** 默认排序方式：与 domain sortInventoryProducts / SQL buildOrderByClause 的 default 分支一致 */
export const DEFAULT_INVENTORY_PRODUCT_SORT: InventoryStockSortValue = 'alert';

/** 预警排序分级值：0 缺货 / 1 预警 / 2 正常 */
export type InventoryAlertSortLevel = 0 | 1 | 2;

/**
 * 库存商品列表游标内容：与对应排序的 ORDER BY 键一一对应，`id` 作末级 tie-breaker。
 *
 * 序列化格式为 `keys: [sortBy, ...排序键值]` + `id`：把 sortBy 编进游标，
 * 切换排序方式后继续回传旧游标会因 sortBy 不匹配被 400 拒绝，避免按错误的键比较。
 */
export type InventoryProductCursor =
  | {
      sortBy: 'alert';
      level: InventoryAlertSortLevel;
      stock: number;
      id: number;
    }
  | { sortBy: 'stock_asc' | 'stock_desc'; stock: number; id: number }
  | { sortBy: 'name'; name: string; id: number };

/** 库存商品列表分页参数归一结果 */
export interface InventoryProductPaging {
  /** 页码：仅用于 meta 回填，游标路径下不再参与取数 */
  page: number;
  /** 实际生效的每页条数（已按上限钳制） */
  limit: number;
  /** 兼容期 offset：仅在未传 cursor 时生效 */
  offset: number;
  /** 游标：null 表示第一页或走 offset 兼容路径 */
  cursor: InventoryProductCursor | null;
}

/** 预警分级排序值：与 SQL 的 CASE 表达式、domain 的 getInventoryAlertSortOrder 同口径 */
export const resolveInventoryAlertSortLevel = (
  stock: number,
  alertThreshold: number,
): InventoryAlertSortLevel => {
  if (stock <= 0) {
    return 0;
  }
  if (stock <= alertThreshold) {
    return 1;
  }
  return 2;
};

/** 编码列表游标（前端原样回传 nextCursor 即可） */
export const encodeInventoryProductCursor = (
  row: { id: number; name: string; stock: number; alertThreshold: number },
  sortBy: InventoryStockSortValue = DEFAULT_INVENTORY_PRODUCT_SORT,
): string => {
  if (sortBy === 'name') {
    return encodeCursor({ keys: ['name', row.name], id: row.id });
  }
  if (sortBy === 'alert') {
    return encodeCursor({
      keys: [
        'alert',
        resolveInventoryAlertSortLevel(row.stock, row.alertThreshold),
        row.stock,
      ],
      id: row.id,
    });
  }
  return encodeCursor({ keys: [sortBy, row.stock], id: row.id });
};

const assertSafeIntegerKey = (value: string | number | undefined): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new BadRequestException(CURSOR_INVALID_MESSAGE);
  }
  return value;
};

/**
 * 解码列表游标：空值视为第一页；格式非法或与当前排序方式不匹配一律 400。
 */
export const decodeInventoryProductCursor = (
  raw: string | null | undefined,
  expectedSortBy: InventoryStockSortValue = DEFAULT_INVENTORY_PRODUCT_SORT,
): InventoryProductCursor | null => {
  const payload = decodeCursor(raw);
  if (!payload) {
    return null;
  }

  const [sortKey, ...keys] = payload.keys;
  if (sortKey !== expectedSortBy) {
    // 游标归属其他排序方式：继续用会按错误的键比较，翻页结果会错乱
    throw new BadRequestException('cursor 与当前排序方式不匹配，请重新加载');
  }

  if (expectedSortBy === 'name') {
    const name = keys[0];
    if (keys.length !== 1 || typeof name !== 'string' || name.length === 0) {
      throw new BadRequestException(CURSOR_INVALID_MESSAGE);
    }
    return { sortBy: 'name', name, id: payload.id };
  }

  if (expectedSortBy === 'alert') {
    const level = keys[0];
    if (keys.length !== 2 || (level !== 0 && level !== 1 && level !== 2)) {
      throw new BadRequestException(CURSOR_INVALID_MESSAGE);
    }
    return {
      sortBy: 'alert',
      level,
      stock: assertSafeIntegerKey(keys[1]),
      id: payload.id,
    };
  }

  if (keys.length !== 1) {
    throw new BadRequestException(CURSOR_INVALID_MESSAGE);
  }
  return {
    sortBy: expectedSortBy,
    stock: assertSafeIntegerKey(keys[0]),
    id: payload.id,
  };
};

/**
 * 游标条件（原生 SQL 片段）：只保留严格排在游标之后的行。
 *
 * 条件必须与 buildOrderByClause 的排序链逐级对应：
 * - alert：分级 ASC → stock ASC → id ASC；
 * - stock_asc：stock ASC → id ASC；
 * - stock_desc：stock DESC → id ASC（id 始终正序，与 SQL ORDER BY 一致）。
 */
export const buildInventoryProductCursorSql = (
  cursor: InventoryProductCursor,
): Prisma.Sql => {
  if (cursor.sortBy === 'name') {
    // name 排序走内存路径（localeCompare 中文拼音序），不会进入 SQL 游标分支
    return Prisma.empty;
  }

  if (cursor.sortBy === 'alert') {
    const levelSql = Prisma.sql`(CASE
      WHEN stock <= 0 THEN 0
      WHEN stock <= alert_threshold THEN 1
      ELSE 2
    END)`;
    return Prisma.sql`AND (
      ${levelSql} > ${cursor.level}
      OR (
        ${levelSql} = ${cursor.level}
        AND (
          stock > ${cursor.stock}
          OR (stock = ${cursor.stock} AND id > ${cursor.id})
        )
      )
    )`;
  }

  const stockCompare =
    cursor.sortBy === 'stock_asc'
      ? Prisma.sql`stock > ${cursor.stock}`
      : Prisma.sql`stock < ${cursor.stock}`;
  return Prisma.sql`AND (${stockCompare} OR (stock = ${cursor.stock} AND id > ${cursor.id}))`;
};

/**
 * 内存路径游标过滤：只保留严格排在游标之后的行（仅 name 排序使用）。
 *
 * 中文拼音序无法下推 PG（默认 collation 是码点序），因此与排序共用
 * compareInventoryProductName 同一口径，保证「排序」与「游标边界」严格一致。
 */
export const filterInventoryProductsAfterCursor = <
  T extends { id: number; name: string },
>(
  rows: readonly T[],
  cursor: InventoryProductCursor | null,
): T[] => {
  if (!cursor || cursor.sortBy !== 'name') {
    return [...rows];
  }
  return rows.filter((row) => compareInventoryProductName(row, cursor) > 0);
};

/** 分页参数归一：cursor 优先，缺省回退 page/pageSize（兼容期双路径并存） */
export const resolveInventoryProductPaging = (
  query: Pick<
    InventoryProductListQueryInput,
    'page' | 'pageSize' | 'cursor' | 'sortBy'
  >,
  options: { defaultPageSize: number; maxPageSize: number },
): InventoryProductPaging => {
  // 复用既有归一逻辑：offset 路径的 page/skip/take 语义必须与迁移前逐字一致
  const { page, skip, take } = resolvePagination(
    query.page,
    query.pageSize,
    options.defaultPageSize,
    options.maxPageSize,
  );
  return {
    page,
    limit: take,
    offset: skip,
    cursor: decodeInventoryProductCursor(
      query.cursor,
      query.sortBy ?? DEFAULT_INVENTORY_PRODUCT_SORT,
    ),
  };
};
