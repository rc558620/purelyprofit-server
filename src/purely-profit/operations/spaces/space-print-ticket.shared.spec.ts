/** 空间云打印票面模板：顾客与人数同行展示回归。 */
import { buildSpaceCloudTicketContent } from './space-print-ticket.shared';
import type { SpacePrintOrder } from './space-print-receipt.shared';

const buildOrder = (
  overrides: Partial<SpacePrintOrder> = {},
): SpacePrintOrder => ({
  orderNo: 'SO20261218001',
  storeName: '测试门店2',
  spaceName: 'A02',
  spaceType: '包间',
  guestName: 'American',
  guestCount: 2,
  startTimeLabel: '2026-12-18 18:27',
  endTimeLabel: '2026-12-18 18:30',
  startedAt: 0,
  settledAt: 0,
  durationLabel: '3分钟',
  billingModeLabel: '混合',
  hourlyRate: 0.02,
  timeCost: 0.01,
  timeFeeLabel: '1分钟',
  items: [],
  itemsCost: 0,
  renewDeduction: 0,
  prepaidDeduction: 0,
  selfOrderDeduction: 0,
  cardDeduction: 0,
  voucherConsumption: 0,
  totalAmount: 0.01,
  paymentMethod: 'groupon_voucher',
  paymentMethodLabel: '美团团购',
  note: null,
  operatorName: 'Jeffrey',
  ...overrides,
});

describe('buildSpaceCloudTicketContent', () => {
  it('顾客与人数放一行：顾客在前、人数在后，中间留两个空格间距', () => {
    const content = buildSpaceCloudTicketContent('测试门店2', buildOrder());

    expect(content).toContain('顾客：American  人数：2人<BR>');
    const lines = content.split('<BR>');
    expect(lines).not.toContain('顾客：American');
    expect(lines).not.toContain('人数：2人');
    expect(content).toContain('支付方式：美团团购<BR>');
  });

  it('计费与时长合并一行：计费在左、时长在右，中间留两个空格间距（普通单与套餐单同口径）', () => {
    const content = buildSpaceCloudTicketContent('测试门店2', buildOrder());
    expect(content).toContain('计费：混合  时长：3分钟<BR>');
    const lines = content.split('<BR>');
    expect(lines).not.toContain('时长：3分钟');
    expect(lines).not.toContain('计费：混合');

    const packageContent = buildSpaceCloudTicketContent(
      '测试门店2',
      buildOrder({ packageName: '欢享理疗套餐', packagePaid: 398 }),
    );
    expect(packageContent).toContain('计费：混合  时长：3分钟<BR>');
  });

  it('仅有顾客或仅有人数时保持单字段展示', () => {
    expect(
      buildSpaceCloudTicketContent(
        '测试门店2',
        buildOrder({ guestCount: null }),
      ),
    ).toContain('顾客：American<BR>');
    expect(
      buildSpaceCloudTicketContent(
        '测试门店2',
        buildOrder({ guestName: null }),
      ),
    ).toContain('人数：2人<BR>');
    const noGuest = buildSpaceCloudTicketContent(
      '测试门店2',
      buildOrder({ guestName: null, guestCount: null }),
    );
    expect(noGuest).not.toContain('顾客：');
    expect(noGuest).not.toContain('人数：');
  });
});
