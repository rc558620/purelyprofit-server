// 团购券订单列表映射：状态文案 / 时间格式 / 列表条目
import type { ClubVoucherOrderStatusValue } from './club-voucher-orders.types';
import { isUnfulfilledUserVerified } from './club-voucher-order-expiry.helper';
import { resolveVoucherOrderPackageKind } from './club-voucher-order-space-package.helper';

/** 状态 → 展示文案 */
export const STATUS_LABEL_MAP: Record<string, string> = {
  unpaid: '待支付',
  pending: '待使用',
  used: '已使用',
  refunded: '已退款',
  expired: '已过期',
};

/** 时间格式：YYYY-MM-DD HH:mm（上海时区固定偏移） */
export const formatDateTime = (date: Date): string => {
  const shanghai = new Date(date.getTime() + 8 * 60 * 60_000);
  const pad = (value: number): string => String(value).padStart(2, '0');
  return [
    shanghai.getUTCFullYear(),
    '-',
    pad(shanghai.getUTCMonth() + 1),
    '-',
    pad(shanghai.getUTCDate()),
    ' ',
    pad(shanghai.getUTCHours()),
    ':',
    pad(shanghai.getUTCMinutes()),
  ].join('');
};

/** 时间格式：YYYY-MM-DD */
export const formatDate = (date: Date): string =>
  formatDateTime(date).slice(0, 10);

/** 团购券订单查询返回的列表字段 */
export type VoucherOrderListItem = {
  id: number;
  orderNo: string;
  voucherCode: string | null;
  platform: string;
  productName: string;
  quantity: number;
  personCount: number | null;
  originalAmountFen: number;
  discountAmountFen: number;
  paidAmountFen: number;
  status: string;
  expiresAt: Date | null;
  createdAt: Date;
  /** 退款占位（存在即「退款处理中」，此时券不可核销） */
  refundNo: string | null;
  /** 券用途：历史行 / 测试构造兜底 space */
  usage?: string | null;
  /** 套餐版本 ID / 版本号（用于派生 packageKind） */
  packageVersionId?: number | null;
  packageVersion?: number | null;
  /** 顾客端立即核销时间（判断「已核销，待商家录单/开台」展示文案） */
  verifyAt?: Date | null;
  /** 店员履约/开台核销时间 */
  usedAt?: Date | null;
  /** 空间开台会话 ID */
  usedSessionId?: number | null;
  /** 餐饮扫码点餐单 ID */
  usedScanOrderId?: number | null;
};

/**
 * 展示文案：
 * - 空间券已绑定开台会话 → 「已开台使用」；
 * - 顾客自核销但尚未履约（未绑会话/扫码单）→ 餐饮显示「已核销，待商家录单」，
 *   空间显示「已核销，待商家开台」，不再显示「已使用」。
 */
export const resolveClubVoucherStatusLabel = (
  order: Pick<
    VoucherOrderListItem,
    | 'status'
    | 'usage'
    | 'verifyAt'
    | 'usedAt'
    | 'usedSessionId'
    | 'usedScanOrderId'
  >,
): string => {
  if (order.status === 'used') {
    if (order.usedSessionId != null) {
      return '已开台使用';
    }
    if (isUnfulfilledUserVerified(order)) {
      return order.usage === 'scan_ordering'
        ? '已核销，待商家录单'
        : '已核销，待商家开台';
    }
  }
  return STATUS_LABEL_MAP[order.status] ?? order.status;
};

/** 状态值守卫（兜底返回 pending） */
export const toStatusValue = (status: string): ClubVoucherOrderStatusValue => {
  if (
    status === 'unpaid' ||
    status === 'pending' ||
    status === 'used' ||
    status === 'refunded' ||
    status === 'expired'
  ) {
    return status;
  }
  return 'pending';
};

/** 订单实体 → 列表条目 */
export const toListItem = (
  order: VoucherOrderListItem,
  storeName: string,
  image: string,
) => ({
  orderNo: order.orderNo,
  voucherCode: order.voucherCode ?? undefined,
  platform: order.platform,
  productName: order.productName,
  quantity: order.quantity,
  personCount: order.personCount ?? undefined,
  originalAmountFen: order.originalAmountFen,
  discountAmountFen: order.discountAmountFen,
  paidAmountFen: order.paidAmountFen,
  status: toStatusValue(order.status),
  statusLabel: resolveClubVoucherStatusLabel(order),
  usage:
    order.usage === 'scan_ordering'
      ? ('scan_ordering' as const)
      : ('space' as const),
  packageKind: resolveVoucherOrderPackageKind(order),
  storeName,
  image: image || undefined,
  expireDate: order.expiresAt ? formatDate(order.expiresAt) : undefined,
  createdAtLabel: formatDateTime(order.createdAt),
  // 已退款订单保留 refundNo 作为审计凭证，只有「仍在可退状态」才是退款处理中
  refunding: order.refundNo !== null && order.status !== 'refunded',
});
