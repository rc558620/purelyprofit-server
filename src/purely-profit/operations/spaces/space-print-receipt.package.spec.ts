import {
  mapSpaceReceiptOrder,
  type SpaceReceiptSaleOrder,
} from './space-print-receipt.mapper';
import {
  buildSpaceCloudTicketContent,
  buildSpaceEscPosTicket,
} from './space-print-ticket.shared';
import { EscPosTicketBuilder } from '../scan-ordering/escpos-ticket.builder';

const buildPackageSaleOrder = (): SpaceReceiptSaleOrder =>
  ({
    orderNo: 'SO20261220001',
    note: null,
    operatorNameSnapshot: '小王',
    paymentMethod: 'wechat',
    voucherPlatform: null,
    grouponPlatform: null,
    store: { name: '测试门店' },
    refund: null,
    spaceSession: {
      storeId: 18,
      status: 'settled',
      guestName: '张三',
      guestCount: 2,
      startTime: new Date('2026-12-20T10:00:00+08:00'),
      endTime: new Date('2026-12-20T13:30:00+08:00'),
      billingMode: 'mixed',
      hourlyRate: 6000,
      timeCost: 3000,
      itemsCost: 2400,
      packageNameSnapshot: '欢享理疗套餐',
      packagePaidAmountFen: 39800,
      voucherOrderId: 501,
      packageSpacePolicy: 'included_minutes',
      packageIncludedMinutes: 180,
      prepaidVoucherPlatform: null,
      prepaidGrouponPlatform: null,
      space: { name: 'A02', type: { name: '包间' } },
      sessionItems: [
        {
          productId: 'SYS_PACKAGE_CONSUMPTION',
          productName: '欢享理疗套餐（团购套餐）',
          salePrice: 39800,
          quantity: 1,
          specNames: null,
          sourceType: null,
          sourceChannel: null,
        },
        {
          productId: 'SYS_PACKAGE_PAID',
          productName: '团购套餐已付',
          salePrice: 39800,
          quantity: 1,
          specNames: null,
          sourceType: null,
          sourceChannel: null,
        },
        {
          productId: 'SYS_PACKAGE_SPACE_FEE',
          productName: '空间费用（超时 30分钟）',
          salePrice: 3000,
          quantity: 1,
          specNames: null,
          sourceType: null,
          sourceChannel: null,
        },
        {
          productId: '301',
          productName: '百威啤酒',
          salePrice: 1200,
          quantity: 2,
          specNames: null,
          sourceType: null,
          sourceChannel: null,
        },
      ],
      packageItems: [
        {
          id: 1,
          kind: 'service',
          productNameSnapshot: '针灸',
          unitSnapshot: '次',
          specsSnapshot: [{ specOptionNameSnapshot: '深度' }],
          totalQuantity: 1,
          sortOrder: 0,
        },
        {
          id: 2,
          kind: 'goods',
          productNameSnapshot: '精油',
          unitSnapshot: '瓶',
          totalQuantity: 1,
          sortOrder: 1,
        },
      ],
    },
  }) as unknown as SpaceReceiptSaleOrder;

describe('空间套餐小票分组', () => {
  it('映射：套餐已含/额外消费/空间费用分列，合计只收未付部分', () => {
    const receipt = mapSpaceReceiptOrder(buildPackageSaleOrder());

    expect(receipt.packageName).toBe('欢享理疗套餐');
    expect(receipt.packageItems).toEqual([
      {
        name: '针灸',
        quantity: 1,
        kind: 'service',
        unit: '次',
        specNames: ['深度'],
      },
      { name: '精油', quantity: 1, kind: 'goods', unit: '瓶' },
    ]);
    expect(receipt.packagePaid).toBe(398);
    expect(receipt.packageSpacePolicy).toBe('included_minutes');
    expect(receipt.packageIncludedMinutes).toBe(180);
    expect(receipt.spaceFee).toBe(30);
    expect(receipt.spaceFeeLabel).toBe('含180分钟·超时 30分钟');
    // 商品明细只保留额外加购（套餐父行/已付行/空间费不进额外消费）
    expect(receipt.items).toEqual([
      {
        name: '百威啤酒',
        quantity: 2,
        unitPrice: 12,
        subtotal: 24,
        sourceType: null,
        sourceChannel: null,
      },
    ]);
    expect(receipt.itemsCost).toBe(24);
    // 398（套餐已付）+ 24（加购）+ 30（空间费）- 398（套餐已付抵扣）= 54
    expect(receipt.totalAmount).toBe(54);
    expect(receipt.paymentMethodLabel).toBe('微信');
  });

  it('云打印票面：套餐内容按普通商品格式展示（无价格、无套餐已含），额外消费与空间费用分组', () => {
    const receipt = mapSpaceReceiptOrder(buildPackageSaleOrder());
    const content = buildSpaceCloudTicketContent('测试门店', receipt);

    expect(content).toContain('套餐：欢享理疗套餐<BR>');
    expect(content).toContain('计费：混合  时长：3小时30分钟<BR>');
    expect(content).not.toContain('套餐已含');
    expect(content).toContain('针灸 x1<BR>');
    expect(content).toContain('  深度<BR>');
    expect(content).toContain('精油 x1<BR>');
    expect(content).toContain('额外消费<BR>');
    expect(content).toContain('百威啤酒 x2  ￥24.00<BR>');
    expect(content).toContain('额外消费合计：￥24.00<BR>');
    expect(content).toContain('套餐已付：￥398.00<BR>');
    expect(content).toContain('空间费用 (含180分钟·超时 30分钟)：￥30.00<BR>');
    expect(content).not.toContain('套餐已付抵扣');
    expect(content).toContain('合计：￥54.00<BR>');
    expect(content).toContain('空间费率：￥60.00/小时<BR>');
    expect(content).not.toContain('商品明细<BR>');
    expect(content).not.toContain('台位费');
  });

  it('ESC/POS 票面：套餐内容按同样格式下发（无价格、无套餐已含）', () => {
    const receipt = mapSpaceReceiptOrder(buildPackageSaleOrder());
    const ticket = buildSpaceEscPosTicket(receipt, '测试门店', null);
    const text = new EscPosTicketBuilder('utf8')
      .buildSpaceTicket(ticket)
      .toString('utf8');

    expect(text).toContain('套餐：欢享理疗套餐');
    expect(text).toContain('计费：混合  时长：3小时30分钟');
    expect(text).not.toContain('套餐已含');
    expect(text).toContain('针灸 x1');
    expect(text).toContain('  深度');
    expect(text).toContain('精油 x1');
    expect(text).toContain('额外消费');
    expect(text).toContain('额外消费合计：￥24.00');
    expect(text).toContain('套餐已付：￥398.00');
    expect(text).toContain('空间费用 (含180分钟·超时 30分钟)：￥30.00');
    expect(text).not.toContain('套餐已付抵扣');
    expect(text).toContain('合计：￥54.00');
  });

  it('含时套餐未超时：空间费用按「含N分钟」展示 0 元（云打印/ESC/POS 同口径）', () => {
    const saleOrder = buildPackageSaleOrder();
    const session = saleOrder.spaceSession;
    if (!session) throw new Error('fixture spaceSession missing');
    session.sessionItems = session.sessionItems.filter(
      (item) => item.productId !== 'SYS_PACKAGE_SPACE_FEE',
    );
    const receipt = mapSpaceReceiptOrder(saleOrder);

    expect(receipt.spaceFee).toBe(0);
    expect(receipt.spaceFeeLabel).toBe('含180分钟');

    const content = buildSpaceCloudTicketContent('测试门店', receipt);
    expect(content).toContain('空间费用 (含180分钟)：￥0.00<BR>');
    expect(content).toContain('合计：￥24.00<BR>');

    const ticket = buildSpaceEscPosTicket(receipt, '测试门店', null);
    const text = new EscPosTicketBuilder('utf8')
      .buildSpaceTicket(ticket)
      .toString('utf8');
    expect(text).toContain('空间费用 (含180分钟)：￥0.00');
    expect(text).toContain('合计：￥24.00');
  });

  it('减免套餐（no_fee/waived）：空间费用按「空间费用（减免）」展示 0 元（云打印/ESC/POS 同口径）', () => {
    for (const policy of ['no_fee', 'waived'] as const) {
      const saleOrder = buildPackageSaleOrder();
      const session = saleOrder.spaceSession;
      if (!session) throw new Error('fixture spaceSession missing');
      session.packageSpacePolicy = policy;
      session.sessionItems = session.sessionItems.filter(
        (item) => item.productId !== 'SYS_PACKAGE_SPACE_FEE',
      );
      const receipt = mapSpaceReceiptOrder(saleOrder);

      expect(receipt.spaceFee).toBe(0);
      expect(receipt.spaceFeeLabel).toBe('减免');

      const content = buildSpaceCloudTicketContent('测试门店', receipt);
      expect(content).toContain('空间费用（减免）：￥0.00<BR>');

      const ticket = buildSpaceEscPosTicket(receipt, '测试门店', null);
      const text = new EscPosTicketBuilder('utf8')
        .buildSpaceTicket(ticket)
        .toString('utf8');
      expect(text).toContain('空间费用（减免）：￥0.00');
    }
  });
});
