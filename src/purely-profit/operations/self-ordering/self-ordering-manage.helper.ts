// 商家端自助订单只读查询条件与响应映射（仅已支付已入账订单，进度只看 settledAt）
import type { Prisma } from '@prisma/client';
import { buildTimeRange } from '../voucher-orders/voucher-order-management.helper';
import { VoucherOrderTimePreset } from '../voucher-orders/dto/voucher-order-management.dto';
import type { SelfOrderResponseRow } from '../../../purely-club/self-ordering/club-self-ordering-order.mapper';
import {
  type QueryProfitSelfOrdersDto,
  type SelfOrderManageItemDto,
  SelfOrderListFilter,
} from './dto/self-ordering-manage.dto';

/** 组装门店 + 已支付 + 入账进度（settledAt）+ 时间范围 + 关键词筛选（count 与列表共用） */
export const buildProfitSelfOrderWhere = (
  storeId: number,
  query: QueryProfitSelfOrdersDto,
): Prisma.SelfOrderWhereInput => {
  const timeRange = buildTimeRange({
    preset: query.preset ?? VoucherOrderTimePreset.TODAY,
    ...(query.date ? { date: query.date } : {}),
  });
  const filter = query.status ?? SelfOrderListFilter.ALL;
  const settledWhere: Prisma.SelfOrderWhereInput =
    filter === SelfOrderListFilter.POSTED
      ? { settledAt: null }
      : filter === SelfOrderListFilter.SETTLED
        ? { settledAt: { not: null } }
        : {};

  return {
    storeId,
    paymentStatus: 'paid',
    deletedAt: null,
    ...settledWhere,
    ...(timeRange ? { createdAt: timeRange } : {}),
    ...(query.keyword
      ? {
          OR: [
            { orderNo: { contains: query.keyword, mode: 'insensitive' } },
            {
              items: {
                some: {
                  productName: {
                    contains: query.keyword,
                    mode: 'insensitive',
                  },
                },
              },
            },
          ],
        }
      : {}),
  };
};

/** 数据库行 → 商家端只读列表 DTO（金额保持分为权威值） */
export const toProfitSelfOrderItem = (
  row: SelfOrderResponseRow,
  spaceName: string,
): SelfOrderManageItemDto => ({
  id: row.id,
  orderNo: row.orderNo,
  storeId: row.storeId,
  sessionId: row.sessionId,
  spaceId: row.spaceId,
  spaceName,
  settledAt: row.settledAt?.toISOString() ?? null,
  itemTotalAmount: row.itemTotalAmount,
  payableAmount: row.payableAmount,
  remark: row.remark,
  createdAt: row.createdAt.toISOString(),
  items: row.items.map((item) => ({
    id: item.id,
    productId: item.productId,
    productName: item.productName,
    categoryName: item.categoryName,
    imageUrl: item.imageUrl,
    specNames: (item.specs ?? []).map((spec) => spec.specOptionNameSnapshot),
    salePrice: item.salePrice,
    quantity: item.quantity,
    lineTotalAmount: item.salePrice * item.quantity,
  })),
});
