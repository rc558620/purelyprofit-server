import { SalesPaymentMethod } from '@prisma/client';
import { mapPaymentItems } from './handover-page-payment';
import { buildSpaceConsumptionPaymentIndex } from './handover-space-session-payment';
import { sumSettledSpaceRevenueDbCents } from './handover-revenue.loaders';
import { resolveTimeCategory } from './handover.constants';
import type { PaymentOrderItemSource } from './handover-order-row.types';
import { resolveOrderItemPaymentDisplay } from './handover-order-item.mapper';

const buildPackageOrderSession = () => ({
  prepaidPaymentMethod: null,
  prepaidCustomerPaymentMethod: null,
  prepaidGrouponPlatform: null,
  prepaidGrouponCode: null,
  prepaidAmount: null,
  sessionRenewRecords: [],
});

const buildItem = (params: {
  id: number;
  productName: string;
  categoryName: string;
  salePrice: number;
  quantity?: number;
}): PaymentOrderItemSource =>
  ({
    id: params.id,
    productName: params.productName,
    categoryName: params.categoryName,
    salePrice: params.salePrice,
    quantity: params.quantity ?? 1,
    order: {
      id: 900,
      paymentMethod: SalesPaymentMethod.wechat,
      grouponCode: null,
      scanOrder: null,
      spaceSession: buildPackageOrderSession(),
    },
  }) as unknown as PaymentOrderItemSource;

const PACKAGE_ITEMS: PaymentOrderItemSource[] = [
  buildItem({
    id: 1,
    productName: '欢享理疗套餐（团购套餐）',
    categoryName: '团购套餐',
    salePrice: 39800,
  }),
  buildItem({
    id: 2,
    productName: '团购套餐已付',
    categoryName: '团购套餐',
    salePrice: 39800,
  }),
  buildItem({
    id: 3,
    productName: '空间费用（超时 30分钟）',
    categoryName: '空间费用',
    salePrice: 3000,
  }),
  buildItem({
    id: 4,
    productName: '百威啤酒',
    categoryName: '酒水',
    salePrice: 1200,
    quantity: 2,
  }),
];

describe('交班空间套餐口径', () => {
  it('支付方式汇总：套餐已付归团购，现场加购与空间费记到结账支付方式', () => {
    const payments = mapPaymentItems(PACKAGE_ITEMS);
    const byMethod = new Map(payments.map((item) => [item.method, item]));

    expect(byMethod.get('groupon_voucher' as SalesPaymentMethod)).toEqual(
      expect.objectContaining({ amount: 398, label: '团购' }),
    );
    expect(byMethod.get(SalesPaymentMethod.wechat)).toEqual(
      expect.objectContaining({ amount: 54, label: '微信' }),
    );
    // 套餐已付抵扣标记行不单独计入，避免 398 被算两次
    expect(payments.reduce((sum, item) => sum + item.amount, 0)).toBeCloseTo(
      452,
      2,
    );
  });

  it('消费行支付来源索引：套餐父行/已付标记不占结算资金，空间费与加购归结账资金', () => {
    const index = buildSpaceConsumptionPaymentIndex(PACKAGE_ITEMS);

    expect(index.has(1)).toBe(false);
    expect(index.has(2)).toBe(false);
    expect(index.get(3)?.paymentMethod).toBe(SalesPaymentMethod.wechat);
    expect(index.get(4)?.paymentMethod).toBe(SalesPaymentMethod.wechat);
  });

  it('交班明细支付显示：套餐父行与已付标记显示纯利宝团购，空间费跟随结账方式', () => {
    const packageDisplay = resolveOrderItemPaymentDisplay(
      PACKAGE_ITEMS[0] as never,
    );
    expect(packageDisplay.paymentLabel).toBe('纯利宝团购');
    const paidDisplay = resolveOrderItemPaymentDisplay(
      PACKAGE_ITEMS[1] as never,
    );
    expect(paidDisplay.paymentLabel).toBe('纯利宝团购');
    const spaceFeeDisplay = resolveOrderItemPaymentDisplay(
      PACKAGE_ITEMS[2] as never,
    );
    expect(spaceFeeDisplay.paymentLabel).toBe('微信');
  });

  it('本班空间营收：timeCost + itemsCost + 套餐已付计入一次', () => {
    expect(
      sumSettledSpaceRevenueDbCents([
        { timeCost: 3000, itemsCost: 2400, packagePaidAmountFen: 39800 },
        { timeCost: null, itemsCost: 2000 },
      ]),
    ).toBe(47200);
  });

  it('本班空间营收：自助下单已在线支付抵扣不计入本班营收（5 元 2 件扣除 10 元）', () => {
    expect(
      sumSettledSpaceRevenueDbCents([
        {
          timeCost: 0,
          itemsCost: 5000,
          packagePaidAmountFen: 19800,
          sessionItems: [{ salePrice: 500, quantity: 2 }],
        },
      ]),
    ).toBe(23800);
  });

  it('交班时间分类：套餐已付为开台项，空间费用为结账项', () => {
    expect(resolveTimeCategory('欢享理疗套餐（团购套餐）', '纯利宝团购')).toBe(
      'session_start',
    );
    expect(resolveTimeCategory('团购套餐已付', '纯利宝团购')).toBe(
      'session_start',
    );
    expect(resolveTimeCategory('空间费用（超时 30分钟）', '微信')).toBe(
      'session_end',
    );
  });
});
