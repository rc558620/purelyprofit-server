// 团购券订单详情映射：支付方式文案 / 详情 DTO / 优惠拆解展示行
import type { Prisma } from '@prisma/client';
import { Money } from '../../shared/money.utils';
import {
  CLUB_CHANNEL_BALANCE,
  CLUB_CHANNEL_MARKETING_BALANCE,
  CLUB_CHANNEL_WECHAT,
  CLUB_CHANNEL_WECHAT_JSAPI,
} from '../payments/club-payment-channels.constants';
import { formatDateTime, toListItem } from './club-voucher-order-list.mapper';
import { resolveVoucherOrderPackageKind } from './club-voucher-order-space-package.helper';
import {
  buildVoucherOrderSpacePackageDto,
  type VoucherOrderSpacePackageRow,
} from './club-voucher-order-space-package.mapper';

/** 支付方式文案 */
export const PAYMENT_METHOD_LABEL_MAP: Record<string, string> = {
  [CLUB_CHANNEL_WECHAT]: '微信支付',
  [CLUB_CHANNEL_WECHAT_JSAPI]: '微信支付',
  [CLUB_CHANNEL_BALANCE]: '储值余额',
  [CLUB_CHANNEL_MARKETING_BALANCE]: '储值余额',
};

/** 详情 DTO：补充门店名/支付方式/核销与退款信息 */
export const toDetailDto = (
  order: {
    id: number;
    orderNo: string;
    voucherCode: string | null;
    platform: string;
    storeId: number;
    productName: string;
    quantity: number;
    personCount: number | null;
    originalAmountFen: number;
    discountAmountFen: number;
    paidAmountFen: number;
    status: string;
    expiresAt: Date | null;
    createdAt: Date;
    refundNo: string | null;
    usage?: string | null;
    paymentChannel: string;
    verifyAt: Date | null;
    usedAt: Date | null;
    usedStoreId: number | null;
    refundAt: Date | null;
    refundAmountFen: number | null;
    pointsDeductFen: number;
    pointsUsed: number;
    remark: string | null;
    breakdownItems: Prisma.JsonValue | null;
    usedSessionId?: number | null;
    usedScanOrderId?: number | null;
    usedScanOrder?: { orderNo: string } | null;
    usedByStaffName?: string | null;
    packageVersionId?: number | null;
    packageVersion?: number | null;
    packageName?: string | null;
    rightsDescription?: string | null;
    validDaysSnapshot?: number | null;
    packageItems?: Array<{
      menuProductId: number;
      menuProductNameSnapshot: string;
      categoryNameSnapshot: string | null;
      imageUrlSnapshot: string | null;
      quantityPerPack: number;
      purchaseQuantity: number;
      totalQuantity: number;
      unitOriginalPriceFen: number;
      lineOriginalAmountFen: number;
      sortOrder: number;
      specs?: Array<{
        specOptionId: number;
        specGroupNameSnapshot: string | null;
        specOptionNameSnapshot: string;
        extraPriceFen: number;
        sortOrder: number;
      }> | null;
    }> | null;
  } & VoucherOrderSpacePackageRow,
  storeName: string,
  image: string,
  usedStoreName?: string,
  usedScanOrderNo?: string,
) => {
  const base = toListItem(order, storeName, image);
  const packageKind = resolveVoucherOrderPackageKind(order);
  const spacePackage =
    packageKind === 'space_fixed'
      ? buildVoucherOrderSpacePackageDto(order)
      : undefined;
  const packageItems = (order.packageItems ?? []).map((item) => ({
    menuProductId: String(item.menuProductId),
    menuProductName: item.menuProductNameSnapshot,
    ...(item.categoryNameSnapshot
      ? { categoryName: item.categoryNameSnapshot }
      : {}),
    ...(item.imageUrlSnapshot ? { imageUrl: item.imageUrlSnapshot } : {}),
    quantityPerPack: item.quantityPerPack,
    purchaseQuantity: item.purchaseQuantity,
    totalQuantity: item.totalQuantity,
    unitPriceFen: item.unitOriginalPriceFen,
    lineAmountFen: item.lineOriginalAmountFen,
    sortOrder: item.sortOrder,
    specs: (item.specs ?? []).map((spec) => ({
      specOptionId: String(spec.specOptionId),
      name: spec.specOptionNameSnapshot,
      ...(spec.specGroupNameSnapshot
        ? { groupName: spec.specGroupNameSnapshot }
        : {}),
      extraPriceFen: spec.extraPriceFen,
      sortOrder: spec.sortOrder,
    })),
  }));
  const packageOriginalAmountFen =
    packageItems.length > 0
      ? packageItems.reduce((sum, item) => sum + item.lineAmountFen, 0)
      : undefined;
  return {
    ...base,
    verifyAt: order.verifyAt ? formatDateTime(order.verifyAt) : undefined,
    usedAt: order.usedAt ? formatDateTime(order.usedAt) : undefined,
    usedStoreName,
    ...(order.usedScanOrderId != null
      ? { usedScanOrderId: order.usedScanOrderId }
      : {}),
    ...(order.usedSessionId != null
      ? { usedSessionId: order.usedSessionId }
      : {}),
    ...(usedScanOrderNo ? { usedScanOrderNo } : {}),
    ...(order.usedByStaffName
      ? { usedByStaffName: order.usedByStaffName }
      : {}),
    refundAt: order.refundAt ? formatDateTime(order.refundAt) : undefined,
    refundAmountFen: order.refundAmountFen ?? undefined,
    // 返还积分数：退款时原路返还给顾客（前端仅展示，不做计算）
    pointsUsed: order.pointsUsed,
    paymentMethodLabel:
      PAYMENT_METHOD_LABEL_MAP[order.paymentChannel] ?? order.paymentChannel,
    orderId: order.orderNo,
    orderTimeLabel: formatDateTime(order.createdAt),
    // 下单备注：顾客填写，空串归一为 undefined（前端为空不展示）
    remark: order.remark ?? undefined,
    // 优惠拆解展示行：优先取落库快照（与服务详情页一致），历史订单降级为汇总三行
    breakdownItems: toDetailBreakdownItems(order),
    ...(packageKind !== 'none'
      ? {
          ...(order.packageVersion != null
            ? { packageVersion: order.packageVersion }
            : {}),
          ...(order.packageName ? { packageName: order.packageName } : {}),
          ...(order.rightsDescription
            ? { rightsDescription: order.rightsDescription }
            : {}),
          ...(order.validDaysSnapshot != null
            ? { validDaysSnapshot: order.validDaysSnapshot }
            : {}),
        }
      : {}),
    ...(packageKind === 'catering_fixed'
      ? {
          ...(packageItems.length > 0 ? { packageItems } : {}),
          ...(packageOriginalAmountFen !== undefined
            ? { packageOriginalAmountFen }
            : {}),
        }
      : {}),
    ...(spacePackage ? { spacePackage } : {}),
  };
};

/** 优惠拆解展示行：快照缺失时按汇总金额生成降级行（应付/已优惠/实付） */
export const toDetailBreakdownItems = (order: {
  originalAmountFen: number;
  discountAmountFen: number;
  paidAmountFen: number;
  pointsDeductFen: number;
  breakdownItems: Prisma.JsonValue | null;
}): Array<{
  id: string;
  label: string;
  value: string;
  isDeduction: boolean;
  isStrikethrough: boolean;
}> => {
  const toYuan = (fen: number): string =>
    Money.fromDbCents(fen).toFixedOutputYuan();
  const snapshot = order.breakdownItems;
  if (Array.isArray(snapshot)) {
    const items = (snapshot as unknown[]).filter(
      (item): item is Record<string, unknown> =>
        typeof item === 'object' && item !== null && !Array.isArray(item),
    );
    if (items.length > 0) {
      // 快照行字段可能来自任意 JSON，统一按字符串安全读取
      const toText = (value: unknown): string =>
        typeof value === 'string' ? value : '';
      const rows = items.map((item) => ({
        id: toText(item.id),
        label: toText(item.label),
        value: toText(item.value),
        isDeduction: item.isDeduction === true,
        isStrikethrough: item.isStrikethrough === true,
      }));
      // 旧版快照补齐：缺"原价"行时置顶插入（划线），订单用了积分且缺"积分抵扣"行时追加
      const hasOriginalPrice = rows.some((row) => row.id === 'original-price');
      if (!hasOriginalPrice) {
        rows.unshift({
          id: 'original-price',
          label: '原价',
          value: `¥${toYuan(order.originalAmountFen)}`,
          isDeduction: false,
          isStrikethrough: true,
        });
      }
      if (
        order.pointsDeductFen > 0 &&
        !rows.some((row) => row.id === 'points')
      ) {
        rows.push({
          id: 'points',
          label: '积分抵扣',
          value: `-¥${toYuan(order.pointsDeductFen)}`,
          isDeduction: true,
          isStrikethrough: false,
        });
      }
      return rows;
    }
  }
  // 已优惠 = 应付（原价）- 实付：完整优惠口径（历史订单存储的 discountAmountFen 可能缺会员价差，不采用）
  const totalDiscountFen = Math.max(
    order.originalAmountFen - order.paidAmountFen,
    0,
  );
  return [
    {
      id: 'payable',
      label: '应付金额',
      value: `¥${toYuan(order.originalAmountFen)}`,
      isDeduction: false,
      isStrikethrough: false,
    },
    {
      id: 'discount',
      label: '已优惠',
      value: `-¥${toYuan(totalDiscountFen)}`,
      isDeduction: true,
      isStrikethrough: false,
    },
    {
      id: 'paid',
      label: '实付款',
      value: `¥${toYuan(order.paidAmountFen)}`,
      isDeduction: false,
      isStrikethrough: false,
    },
  ];
};
