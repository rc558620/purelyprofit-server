// 购卡订单视图：卡片处置聚合与支付状态分离，且不泄露门店内部信息
import { toOrderView } from './club-cards.mapper';

const buildOrder = (overrides: Record<string, unknown> = {}) => ({
  orderNo: 'MC1760000000000ABCD1234',
  planId: 3,
  planNameSnapshot: '年度畅练卡',
  amount: 199900,
  paymentChannel: 'wechat',
  status: 'paid',
  createdAt: new Date('2026-11-01T09:00:00.000Z'),
  expiresAt: new Date('2026-11-01T09:15:00.000Z'),
  paidAt: new Date('2026-11-01T09:05:00.000Z'),
  ...overrides,
});

describe('toOrderView - 卡片处置聚合', () => {
  it('未落账订单：0 张卡，cardVoidStatus 为 none', () => {
    const view = toOrderView({ order: buildOrder(), cardId: null });

    expect(view.cardCount).toBe(0);
    expect(view.voidedCardCount).toBe(0);
    expect(view.cardVoidStatus).toBe('none');
  });

  it('一单多卡部分作废：partial，支付状态仍为 paid', () => {
    const view = toOrderView({
      order: buildOrder(),
      cardId: '12',
      cardAggregate: { cardCount: 3, voidedCardCount: 1 },
    });

    expect(view.cardVoidStatus).toBe('partial');
    expect(view.status).toBe('paid');
    expect(view.cardCount).toBe(3);
    expect(view.voidedCardCount).toBe(1);
  });

  it('全部作废：all，支付状态仍如实保留（作废不是退款）', () => {
    const view = toOrderView({
      order: buildOrder(),
      cardId: '12',
      cardAggregate: { cardCount: 2, voidedCardCount: 2 },
    });

    expect(view.cardVoidStatus).toBe('all');
    expect(view.status).toBe('paid');
    expect(view.status).not.toBe('refunded');
  });

  it('作废不改变实付金额与支付时间', () => {
    const order = buildOrder();
    const view = toOrderView({
      order,
      cardId: '12',
      cardAggregate: { cardCount: 1, voidedCardCount: 1 },
    });

    expect(view.amount).toBe(1999);
    expect(view.paidAt).toBe(order.paidAt.toISOString());
  });

  it('聚合只含数量，不含作废原因与操作人字段', () => {
    const view = toOrderView({
      order: buildOrder(),
      cardId: '12',
      cardAggregate: { cardCount: 1, voidedCardCount: 1 },
    });

    expect(view).not.toHaveProperty('voidReason');
    expect(view).not.toHaveProperty('voidOperatorName');
    expect(view).not.toHaveProperty('operatorName');
  });
});
