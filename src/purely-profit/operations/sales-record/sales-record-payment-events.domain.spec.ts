// 收款 / 退款事件口径：开台预付（券 / 非券）+ 结账补差拆分。
import type { SaleOrderWithItems } from './sales-record.domain';
import { buildSalesRecordPaymentEvents } from './sales-record-payment-events.domain';
import { buildSalesRecordPaymentLabels } from './sales-record-payment-labels.shared';

interface BuildOrderOverrides {
  voucherFaceAmount?: number | null;
  voucherCode?: string | null;
  voucherPlatform?: string | null;
  customerPaymentMethod?: string | null;
  prepaidAmount?: number | null;
  prepaidPaymentMethod?: string | null;
  prepaidCustomerPaymentMethod?: string | null;
  voucherOrderId?: number | null;
  packageSpacePolicy?: string | null;
  packagePaidAmountFen?: number | null;
  cardDeductAmount?: number | null;
  balancePaidAmount?: number | null;
}

const buildOrder = (overrides: BuildOrderOverrides = {}): SaleOrderWithItems =>
  ({
    id: 1,
    storeId: 1,
    // 金额字段只在券口径（grouponVoucherBreakdown）分支被读取，此处默认不触发
    orderNo: '#20261121-001',
    paymentMethod: 'cash',
    customerPaymentMethod: overrides.customerPaymentMethod ?? 'cash',
    voucherCode: overrides.voucherCode ?? null,
    voucherPlatform: overrides.voucherPlatform ?? null,
    voucherFaceAmount: overrides.voucherFaceAmount ?? null,
    cardDeductAmount: overrides.cardDeductAmount ?? 0,
    balancePaidAmount: overrides.balancePaidAmount ?? 0,
    grouponPlatform: null,
    refund: null,
    spaceSession: {
      prepaidAmount: overrides.prepaidAmount ?? null,
      prepaidPaymentMethod: overrides.prepaidPaymentMethod ?? null,
      prepaidCustomerPaymentMethod:
        overrides.prepaidCustomerPaymentMethod ?? null,
      voucherOrderId: overrides.voucherOrderId ?? null,
      packageSpacePolicy: overrides.packageSpacePolicy ?? null,
      packagePaidAmountFen: overrides.packagePaidAmountFen ?? null,
      sessionRenewRecords: [],
    },
  }) as unknown as SaleOrderWithItems;

describe('buildSalesRecordPaymentEvents 开台预付', () => {
  it('现金开台预付：拆成「开台预付 现金 + 结账 现金」两段', () => {
    const events = buildSalesRecordPaymentEvents(
      buildOrder({
        prepaidAmount: 5500,
        prepaidPaymentMethod: 'cash',
        prepaidCustomerPaymentMethod: 'cash',
      }),
      93,
    );

    expect(events).toEqual([
      { kind: 'prepaid', method: 'cash', amount: 55, direction: 'in' },
      { kind: 'checkout_due', method: 'cash', amount: 38, direction: 'in' },
    ]);
  });

  it('历史脏数据（现金预付被写成券面金额）不会被误判为开台券', () => {
    const events = buildSalesRecordPaymentEvents(
      buildOrder({
        // 无券码 / 券平台、顾客支付方式也不是团购券：券面金额不可信
        voucherFaceAmount: 5500,
        customerPaymentMethod: 'cash',
        prepaidAmount: 5500,
        prepaidPaymentMethod: 'cash',
        prepaidCustomerPaymentMethod: 'cash',
      }),
      93,
    );

    expect(events.map((event) => event.kind)).toEqual([
      'prepaid',
      'checkout_due',
    ]);
    expect(events[0].method).toBe('cash');
  });

  it('团购券开台预付：仍按券面记「开台券」，不重复记预付', () => {
    const events = buildSalesRecordPaymentEvents(
      buildOrder({
        voucherFaceAmount: 5500,
        voucherCode: 'MT1',
        voucherPlatform: 'meituan',
        customerPaymentMethod: 'groupon_voucher',
        prepaidAmount: 5500,
        prepaidPaymentMethod: 'cash',
        prepaidCustomerPaymentMethod: 'groupon_voucher',
      }),
      55,
    );

    expect(events).toEqual([
      {
        kind: 'open_voucher',
        method: 'groupon_voucher',
        platform: 'meituan',
        amount: 55,
        direction: 'in',
      },
    ]);
  });
});

describe('buildSalesRecordPaymentEvents 空间套餐', () => {
  it('套餐已付记开台券（纯利宝团购），现场加购/超时只记结账补差', () => {
    const events = buildSalesRecordPaymentEvents(
      buildOrder({
        voucherOrderId: 501,
        packageSpacePolicy: 'included_minutes',
        packagePaidAmountFen: 39800,
      }),
      452,
    );

    expect(events).toEqual([
      {
        kind: 'open_voucher',
        method: 'groupon_voucher',
        platform: 'chunlibao',
        amount: 398,
        direction: 'in',
      },
      { kind: 'checkout_due', method: 'cash', amount: 54, direction: 'in' },
    ]);
  });

  it('套餐已付 + 余额支付现场尾款：事件拆为团购与余额，不把余额算成现金', () => {
    const events = buildSalesRecordPaymentEvents(
      buildOrder({
        voucherOrderId: 501,
        packageSpacePolicy: 'waived',
        packagePaidAmountFen: 19800,
        balancePaidAmount: 3600,
      }),
      234,
    );

    expect(events).toEqual([
      {
        kind: 'open_voucher',
        method: 'groupon_voucher',
        platform: 'chunlibao',
        amount: 198,
        direction: 'in',
      },
      {
        kind: 'checkout_due',
        method: 'balance',
        amount: 36,
        direction: 'in',
      },
    ]);
    const total = events.reduce(
      (sum, event) =>
        sum + (event.direction === 'out' ? -event.amount : event.amount),
      0,
    );
    expect(total).toBe(234);
  });

  it('打印 / CSV 支付方式标签：套餐多来源用「、」分隔，零应收仅团购', () => {
    const mixedOrder = buildOrder({
      voucherOrderId: 501,
      packageSpacePolicy: 'separately_timed',
      packagePaidAmountFen: 6240,
      customerPaymentMethod: 'wechat',
    });
    Object.assign(mixedOrder, { paymentMethod: 'wechat' });
    expect(
      buildSalesRecordPaymentLabels({
        order: mixedOrder,
        payableAmount: 137.2,
      }),
    ).toEqual(['纯利宝团购', '微信']);

    const paidOnlyOrder = buildOrder({
      voucherOrderId: 501,
      packageSpacePolicy: 'waived',
      packagePaidAmountFen: 6240,
    });
    Object.assign(paidOnlyOrder, { paymentMethod: 'groupon_voucher' });
    expect(
      buildSalesRecordPaymentLabels({
        order: paidOnlyOrder,
        payableAmount: 62.4,
      }),
    ).toEqual(['纯利宝团购']);
    // 套餐零应收：只记开台券（纯利宝团购）一笔，不产生现场尾款事件
    expect(buildSalesRecordPaymentEvents(paidOnlyOrder, 62.4)).toEqual([
      {
        kind: 'open_voucher',
        method: 'groupon_voucher',
        platform: 'chunlibao',
        amount: 62.4,
        direction: 'in',
      },
    ]);
  });

  it('0 元套餐只记现场尾款，不漏算也不造负数退款', () => {
    const events = buildSalesRecordPaymentEvents(
      buildOrder({
        voucherOrderId: 501,
        packageSpacePolicy: 'waived',
        packagePaidAmountFen: 0,
      }),
      24,
    );

    expect(events).toEqual([
      { kind: 'checkout_due', method: 'cash', amount: 24, direction: 'in' },
    ]);
  });

  it('会员卡抵扣 + 余额抵扣 + 现金补差：按真实资金来源拆行且合计等于实付', () => {
    const events = buildSalesRecordPaymentEvents(
      buildOrder({
        cardDeductAmount: 2500,
        balancePaidAmount: 1000,
      }),
      85,
    );

    expect(events).toEqual([
      {
        kind: 'checkout_due',
        method: 'member_card',
        amount: 25,
        direction: 'in',
      },
      { kind: 'checkout_due', method: 'balance', amount: 10, direction: 'in' },
      { kind: 'checkout_due', method: 'cash', amount: 50, direction: 'in' },
    ]);
  });
});
