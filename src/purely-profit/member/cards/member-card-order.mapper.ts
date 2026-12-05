// 售卡订单行数据 → 接口响应：分转元、Date 转毫秒、手机号明文透出、卡片处置聚合
import type { MemberCardOrder } from '@prisma/client';
import { Money } from '../../../shared/money.utils';
import type { MemberCardOrderDto } from './dto/member-card-order.response.dto';
import {
  MEMBER_CARD_ORDER_VOID_STATUS_VALUES,
  type MemberCardOrderVoidStatusValue,
} from './member-card.constants';
import { resolveDisplayPhone } from './member-card.utils';

/** 订单关联卡的处置聚合（由 service 按 orderId 批量统计后传入） */
export interface MemberCardOrderCardAggregate {
  cardCount: number;
  voidedCardCount: number;
}

/**
 * 卡片处置聚合 → 展示状态。
 *
 * 口径：只看本单**已生成**的卡。全部作废要求 cardCount > 0，
 * 否则未落账订单（0 张卡）会被误判成「全部作废」。
 */
export function resolveOrderVoidStatus(
  aggregate: MemberCardOrderCardAggregate,
): MemberCardOrderVoidStatusValue {
  const { cardCount, voidedCardCount } = aggregate;
  if (cardCount <= 0 || voidedCardCount <= 0) {
    return MEMBER_CARD_ORDER_VOID_STATUS_VALUES[0];
  }
  return voidedCardCount >= cardCount ? 'all' : 'partial';
}

/**
 * 单条售卡订单的响应映射。
 *
 * 金额只允许经 Money 换算，禁止在这里手写 /100；
 * 库内 `customerPhone` 是明文快照（对账需要），对外按完整号码透出，
 * 无法归一化的占位号码（如 club_wechat:xxx）归一化后为空，此时不下发该字段。
 *
 * `status` 是支付事实，`voidStatus` 是卡片处置：两者独立，
 * 作废不回写订单支付状态，因此部分作废的单据仍显示「已支付」。
 */
export function mapMemberCardOrder(
  row: MemberCardOrder,
  aggregate: MemberCardOrderCardAggregate = {
    cardCount: 0,
    voidedCardCount: 0,
  },
): MemberCardOrderDto {
  return {
    id: String(row.id),
    orderNo: row.orderNo,
    planNameSnapshot: row.planNameSnapshot,
    kind: row.kind,
    amount: Money.fromDbCents(row.amount).toOutputYuan(),
    quantity: row.quantity,
    source: row.source,
    status: row.status,
    cardCount: aggregate.cardCount,
    voidedCardCount: aggregate.voidedCardCount,
    voidStatus: resolveOrderVoidStatus(aggregate),
    customerName: row.customerName ?? undefined,
    customerPhone: resolveDisplayPhone(row.customerPhone),
    operatorName: row.operatorName ?? undefined,
    paidAt: row.paidAt === null ? undefined : row.paidAt.getTime(),
    createdAt: row.createdAt.getTime(),
  };
}
