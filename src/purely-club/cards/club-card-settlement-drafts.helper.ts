// 购卡落账批量发卡草稿构造：卡实例与 purchase 流水字段集中拼装，供落账事务一次写入
import { ConflictException } from '@nestjs/common';
import type { MemberCardOrder, Prisma } from '@prisma/client';
import { CLUB_CARD_ERROR_CODE, clubCardError } from './club-cards.errors';
import { buildCardNo } from './club-card-code.utils';

/** 由订单与有效期构造本单全部持卡实例草稿（一单 quantity 张） */
export function buildCardDrafts(
  order: MemberCardOrder,
  paidAt: Date,
  expiresAt: Date,
  totalTimes: number | null,
): Prisma.MemberCardCreateManyInput[] {
  return Array.from({ length: order.quantity }, (_, index) => ({
    storeId: order.storeId,
    planId: order.planId,
    cardNo: buildCardNo(order.orderNo, index),
    kind: order.kind,
    nameSnapshot: order.planNameSnapshot,
    customerId: order.customerId,
    status: 'active',
    startsAt: paidAt,
    expiresAt,
    totalTimes,
    usedTimes: totalTimes === null ? null : 0,
    remainTimes: totalTimes,
    pricePaid: order.unitAmount,
    sourceType: 'club_order',
    orderId: order.id,
  }));
}

/** 按 createManyAndReturn 返回的卡号映射构造 append-only 办卡流水草稿 */
export function buildCardTransactionDrafts(
  cardDrafts: readonly Prisma.MemberCardCreateManyInput[],
  cardIdByNo: ReadonlyMap<string, number>,
  totalTimes: number | null,
): Prisma.MemberCardTransactionCreateManyInput[] {
  return cardDrafts.map((draft) => {
    const cardId = cardIdByNo.get(String(draft.cardNo));
    if (cardId === undefined) {
      // 返回值与入参一一对应，缺失说明数据库返回异常，整笔落账回滚
      throw new ConflictException(
        clubCardError(
          CLUB_CARD_ERROR_CODE.STATUS_SETTLEMENT_NOT_ALLOWED,
          '购卡发卡结果不完整，落账已回滚',
        ),
      );
    }
    return {
      storeId: draft.storeId,
      cardId,
      changeType: 'purchase',
      status: 'done',
      deltaTimes: totalTimes ?? 0,
      beforeTimes: totalTimes === null ? null : 0,
      afterTimes: totalTimes,
      relatedOrderId: draft.orderId ?? null,
      operatorType: 'club',
      remark: 'C 端购卡开通',
    };
  });
}
