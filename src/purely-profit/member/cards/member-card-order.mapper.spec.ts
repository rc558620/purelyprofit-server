// 售卡订单卡片处置聚合：一单多卡的部分 / 全部作废，与支付状态严格分离
import type { MemberCardOrder } from '@prisma/client';
import {
  mapMemberCardOrder,
  resolveOrderVoidStatus,
} from './member-card-order.mapper';

const buildOrder = (
  overrides: Partial<MemberCardOrder> = {},
): MemberCardOrder =>
  ({
    id: 5,
    orderNo: 'MCO202611010001',
    planNameSnapshot: '10 次卡',
    kind: 'times',
    amount: 1398,
    quantity: 2,
    source: 'club_wechat',
    status: 'paid',
    customerName: '张三',
    customerPhone: '13800000001',
    operatorName: null,
    paidAt: new Date('2026-11-01T10:00:00.000Z'),
    createdAt: new Date('2026-11-01T09:00:00.000Z'),
    ...overrides,
  }) as MemberCardOrder;

describe('resolveOrderVoidStatus - 卡片处置聚合', () => {
  it('未落账订单（0 张卡）不得判为全部作废', () => {
    expect(resolveOrderVoidStatus({ cardCount: 0, voidedCardCount: 0 })).toBe(
      'none',
    );
  });

  it('无作废卡：none', () => {
    expect(resolveOrderVoidStatus({ cardCount: 3, voidedCardCount: 0 })).toBe(
      'none',
    );
  });

  it('一单多卡部分作废：partial', () => {
    expect(resolveOrderVoidStatus({ cardCount: 3, voidedCardCount: 1 })).toBe(
      'partial',
    );
  });

  it('一单多卡全部作废：all', () => {
    expect(resolveOrderVoidStatus({ cardCount: 2, voidedCardCount: 2 })).toBe(
      'all',
    );
  });

  it('脏数据（作废数大于卡总数）按全部作废收敛，不抛错', () => {
    expect(resolveOrderVoidStatus({ cardCount: 1, voidedCardCount: 2 })).toBe(
      'all',
    );
  });
});

describe('mapMemberCardOrder - 作废不改支付状态', () => {
  it('部分作废时支付状态仍为 paid，且不出现 refunded', () => {
    const dto = mapMemberCardOrder(buildOrder({ status: 'paid' }), {
      cardCount: 2,
      voidedCardCount: 1,
    });

    expect(dto.status).toBe('paid');
    expect(dto.voidStatus).toBe('partial');
    expect(dto.cardCount).toBe(2);
    expect(dto.voidedCardCount).toBe(1);
  });

  it('全部作废时支付状态仍如实保留原值', () => {
    const dto = mapMemberCardOrder(buildOrder({ status: 'paid' }), {
      cardCount: 2,
      voidedCardCount: 2,
    });

    expect(dto.status).toBe('paid');
    expect(dto.voidStatus).toBe('all');
  });

  it('作废不改变实付金额与支付时间', () => {
    const order = buildOrder();
    const dto = mapMemberCardOrder(order, {
      cardCount: 1,
      voidedCardCount: 1,
    });

    expect(dto.amount).toBe(13.98);
    expect(dto.paidAt).toBe(order.paidAt?.getTime());
  });

  it('未落账订单返回 none 与 0 计数', () => {
    const dto = mapMemberCardOrder(
      buildOrder({ status: 'unpaid', paidAt: null }),
    );

    expect(dto.voidStatus).toBe('none');
    expect(dto.cardCount).toBe(0);
    expect(dto.voidedCardCount).toBe(0);
  });
});
