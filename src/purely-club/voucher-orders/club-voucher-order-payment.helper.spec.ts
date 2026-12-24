// 普通团购券建单快照回归：购券时冻结商品当前开台计费配置
import { buildVoucherOrderCreateInput } from './club-voucher-order-payment.helper';

describe('club-voucher-order-payment.helper 建单计费快照', () => {
  it('把商品当前开台计费配置写入券单快照', () => {
    const data = buildVoucherOrderCreateInput({
      orderNo: 'VC20261222000001',
      storeId: 11,
      userId: 1,
      customerId: 2,
      product: {
        id: 21,
        name: '计时券',
        categoryName: null,
        price: 8800,
        originalPrice: 12800,
        costPrice: null,
        billingMode: 'timed',
        hourlyRate: 6000,
        countdownMinutes: null,
        countdownPrice: null,
        autoCheckout: false,
      },
      quantity: 1,
      personCount: 2,
      pricing: {
        originalAmountFen: 12800,
        paidAmountFen: 8800,
        pointsDeductFen: 0,
        pointsUsed: 0,
      },
      breakdownItems: [],
      paymentMethod: 'wechat',
    } as never);

    expect(data).toMatchObject({
      billingModeSnapshot: 'timed',
      hourlyRateSnapshot: 6000,
      countdownMinutesSnapshot: null,
      countdownPriceSnapshot: null,
      autoCheckoutSnapshot: false,
    });
  });

  it('倒计时券冻结原时长、台位费与自动结账配置', () => {
    const data = buildVoucherOrderCreateInput({
      orderNo: 'VC20261222000002',
      storeId: 11,
      userId: 1,
      customerId: 2,
      product: {
        id: 22,
        name: '倒计时券',
        categoryName: null,
        price: 8800,
        originalPrice: null,
        costPrice: null,
        billingMode: 'countdown',
        hourlyRate: null,
        countdownMinutes: 90,
        countdownPrice: 6000,
        autoCheckout: true,
      },
      quantity: 1,
      personCount: 2,
      pricing: {
        originalAmountFen: 8800,
        paidAmountFen: 8800,
        pointsDeductFen: 0,
        pointsUsed: 0,
      },
      breakdownItems: [],
      paymentMethod: 'balance',
    } as never);

    expect(data).toMatchObject({
      billingModeSnapshot: 'countdown',
      hourlyRateSnapshot: null,
      countdownMinutesSnapshot: 90,
      countdownPriceSnapshot: 6000,
      autoCheckoutSnapshot: true,
    });
  });
});
