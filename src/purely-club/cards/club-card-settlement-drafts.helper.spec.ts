// 购卡发卡草稿构造测试
import { ConflictException } from '@nestjs/common';
import type { MemberCardOrder } from '@prisma/client';
import {
  buildCardDrafts,
  buildCardTransactionDrafts,
} from './club-card-settlement-drafts.helper';

const order = {
  id: 900,
  orderNo: 'MC900',
  storeId: 11,
  planId: 7,
  planNameSnapshot: '十次卡',
  kind: 'times',
  quantity: 2,
  customerId: 55,
  unitAmount: 9900,
} as unknown as MemberCardOrder;

describe('club-card-settlement-drafts.helper', () => {
  it('按 quantity 构造卡实例草稿，并按 cardNo 映射生成对应 purchase 流水', () => {
    const paidAt = new Date('2026-12-27T10:00:00.000Z');
    const expiresAt = new Date('2027-01-26T15:59:59.999Z');
    const drafts = buildCardDrafts(order, paidAt, expiresAt, 10);

    expect(drafts).toHaveLength(2);
    const rows = drafts.map((d) => String(d.cardNo));
    const cardIdByNo = new Map(
      rows.map((no, index) => [no, 500 + index] as const),
    );
    const transactions = buildCardTransactionDrafts(drafts, cardIdByNo, 10);

    expect(transactions.map((item) => item.cardId).sort()).toEqual([500, 501]);
    expect(
      transactions.every(
        (item) => item.afterTimes === 10 && item.beforeTimes === 0,
      ),
    ).toBe(true);
  });

  it('createManyAndReturn 返回缺卡主键时抛 ConflictException 触发整笔回滚', () => {
    const drafts = buildCardDrafts(order, new Date(), new Date(), null);

    expect(() => buildCardTransactionDrafts(drafts, new Map(), null)).toThrow(
      ConflictException,
    );
  });
});
