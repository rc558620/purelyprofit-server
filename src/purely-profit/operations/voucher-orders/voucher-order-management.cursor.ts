// 商家端券单列表分页：limit 钳制、游标编码/解码、cursor 优先 offset 兼容
import { BadRequestException } from '@nestjs/common';
import {
  CURSOR_INVALID_MESSAGE,
  decodeCursor,
  encodeCursor,
  resolveCursorLimit,
} from '../../../shared/cursor-pagination.utils';
import type { QueryVoucherOrdersDto } from './dto/voucher-order-management.dto';

/** 列表默认每页条数（与 DTO 示例保持一致） */
export const VOUCHER_ORDER_LIST_DEFAULT_LIMIT = 20;

/**
 * 列表单页上限：沿用迁移前的 limit 上限。
 *
 * 前端「静默刷新按已加载条数重拉」依赖这个硬上限，迁移期不得放大。
 */
export const VOUCHER_ORDER_LIST_MAX_LIMIT = 100;

/** 列表游标内容：上一页最后一条的排序键 + 主键 */
export interface VoucherOrderListCursor {
  createdAt: Date;
  id: number;
}

/** 列表分页参数归一结果 */
export interface VoucherOrderListPaging {
  /** 实际生效的每页条数（已按上限钳制） */
  limit: number;
  /** 兼容期 offset：仅在未传 cursor 时生效 */
  offset: number;
  /** 游标：null 表示第一页或走 offset 兼容路径 */
  cursor: VoucherOrderListCursor | null;
}

/** 编码列表游标（前端原样回传 nextCursor 即可） */
export const encodeVoucherOrderCursor = (row: {
  createdAt: Date;
  id: number;
}): string => encodeCursor({ keys: [row.createdAt.getTime()], id: row.id });

/** 解码列表游标：空值视为第一页，格式非法由公共解码器抛 400 */
export const decodeVoucherOrderCursor = (
  raw?: string | null,
): VoucherOrderListCursor | null => {
  const payload = decodeCursor(raw);
  if (!payload) {
    return null;
  }
  const [createdAtMs] = payload.keys;
  if (
    typeof createdAtMs !== 'number' ||
    !Number.isSafeInteger(createdAtMs) ||
    createdAtMs <= 0
  ) {
    throw new BadRequestException(CURSOR_INVALID_MESSAGE);
  }
  return { createdAt: new Date(createdAtMs), id: payload.id };
};

/** 分页参数归一：cursor 优先，缺省回退 offset（兼容期双路径并存） */
export const resolveVoucherOrderListPaging = (
  query: QueryVoucherOrdersDto,
): VoucherOrderListPaging => ({
  limit: resolveCursorLimit(query.limit, {
    defaultLimit: VOUCHER_ORDER_LIST_DEFAULT_LIMIT,
    maxLimit: VOUCHER_ORDER_LIST_MAX_LIMIT,
  }),
  offset: Math.max(query.offset ?? 0, 0),
  cursor: decodeVoucherOrderCursor(query.cursor),
});
