// 销售记录支付方式展示标签：按实际收款构成（paymentEvents）生成，打印 / CSV 同口径。
import { buildGrouponLabel } from '../handover/handover.constants';
import type { GrouponVoucherBreakdown } from './sales-record.domain';
import {
  buildSalesRecordPaymentEvents,
  type SalesRecordPaymentEvent,
  type SalesRecordPaymentEventSource,
} from './sales-record-payment-events.domain';

const PAYMENT_EVENT_METHOD_LABELS: Record<string, string> = {
  cash: '现金',
  wechat: '微信',
  alipay: '支付宝',
  card: '刷卡',
  other: '其他',
  balance: '余额',
  member_card: '会员卡抵扣',
  platform: '平台结算',
};

/** 单条收款事件的展示标签：团购事件带平台名（纯利宝团购/美团团购） */
export const resolvePaymentEventLabel = (
  event: SalesRecordPaymentEvent,
): string => {
  if (
    (event.kind === 'open_voucher' || event.kind === 'voucher_table_fee') &&
    event.platform
  ) {
    return buildGrouponLabel(event.platform);
  }
  if (event.method === 'groupon_voucher') {
    return buildGrouponLabel(null);
  }
  return PAYMENT_EVENT_METHOD_LABELS[event.method] ?? event.method;
};

/**
 * 按订单实际收款构成生成支付方式标签列表（按到账顺序、同标签去重）。
 * 打印 / CSV 等单行文本场景使用「、」拼接，避免只显示结账尾款渠道而漏掉套餐已付等来源。
 */
export const buildSalesRecordPaymentLabels = (params: {
  order: SalesRecordPaymentEventSource;
  payableAmount: number;
  grouponVoucherBreakdown?: GrouponVoucherBreakdown | null;
}): string[] => {
  const events = buildSalesRecordPaymentEvents(
    params.order,
    params.payableAmount,
    params.grouponVoucherBreakdown,
  );
  const labels: string[] = [];
  for (const event of events) {
    if (event.direction !== 'in') continue;
    const label = resolvePaymentEventLabel(event);
    if (label && !labels.includes(label)) {
      labels.push(label);
    }
  }
  return labels;
};
