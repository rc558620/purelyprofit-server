// 自助下单订单读侧契约：「我的自助订单」游标查询计划与分页组装
import type { Prisma } from '@prisma/client';
import { resolveCursorLimit } from '../../shared/cursor-pagination.utils';
import {
  buildClubKeysetWhere,
  decodeClubCursor,
  encodeClubCursor,
  type ClubCursorKeySpec,
} from '../shared/club-keyset-cursor.util';
import type { ListMySelfOrdersQueryDto } from './dto/list-my-self-orders.dto';
import {
  MY_SELF_ORDER_DEFAULT_LIMIT,
  MY_SELF_ORDER_MAX_LIMIT,
} from './dto/list-my-self-orders.dto';
import {
  SELF_ORDER_LIST_SELECT,
  toSelfOrderResponse,
} from './club-self-ordering-order.mapper';

export { SELF_ORDER_LIST_SELECT };

/** 白名单投影后的订单行（详情 / 列表 / 建单回放共用同一结构） */
export type SelfOrderRow = Prisma.SelfOrderGetPayload<{
  select: typeof SELF_ORDER_LIST_SELECT;
}>;

/** 历史列表排序键：createdAt 配 id 兜底构成全序，保证翻页不漏不重 */
const SELF_ORDER_LIST_CURSOR_KEYS: ReadonlyArray<ClubCursorKeySpec> = [
  { field: 'createdAt', nullable: false },
];

const SELF_ORDER_LIST_ORDER_BY: Prisma.SelfOrderOrderByWithRelationInput[] = [
  { createdAt: 'desc' },
  { id: 'desc' },
];

/** 一页历史订单的查询计划（多取一行判断是否还有下一页） */
export interface SelfOrderListPlan {
  readonly where: Prisma.SelfOrderWhereInput;
  readonly orderBy: Prisma.SelfOrderOrderByWithRelationInput[];
  readonly limit: number;
}

/**
 * 「我的自助订单」跨会话查询计划：当前门店 + 当前用户 + 已支付已入账（paymentStatus=paid）+ 未删除。
 * 未支付/取消支付的单从未入房账，不下发到 C 端记录页。
 */
export function planMySelfOrders(
  actorId: number,
  storeId: number,
  query: ListMySelfOrdersQueryDto,
): SelfOrderListPlan {
  const limit = resolveCursorLimit(query.limit, {
    defaultLimit: MY_SELF_ORDER_DEFAULT_LIMIT,
    maxLimit: MY_SELF_ORDER_MAX_LIMIT,
  });
  const position = decodeClubCursor(query.cursor, SELF_ORDER_LIST_CURSOR_KEYS);
  const where: Prisma.SelfOrderWhereInput = {
    storeId,
    clubUserId: actorId,
    paymentStatus: 'paid',
    deletedAt: null,
    ...(position
      ? buildClubKeysetWhere<Prisma.SelfOrderWhereInput>(
          SELF_ORDER_LIST_CURSOR_KEYS,
          position,
        )
      : {}),
  };
  return { where, orderBy: SELF_ORDER_LIST_ORDER_BY, limit };
}

/** 一页历史订单的响应体：条目 + 下一页游标 + 是否还有更多 */
export interface SelfOrderListPage {
  items: Record<string, unknown>[];
  nextCursor: string | null;
  hasMore: boolean;
}

/** 由「多取一行」的结果切片组装分页响应，并提供下一页游标 */
export function buildSelfOrderListPage(
  rows: readonly SelfOrderRow[],
  limit: number,
  spaceNames?: ReadonlyMap<number, string>,
): SelfOrderListPage {
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const lastRow = pageRows.length > 0 ? pageRows[pageRows.length - 1] : null;

  return {
    items: pageRows.map((order) =>
      toSelfOrderResponse(order, spaceNames?.get(order.spaceId)),
    ),
    nextCursor:
      hasMore && lastRow
        ? encodeClubCursor([lastRow.createdAt], lastRow.id)
        : null,
    hasMore,
  };
}
