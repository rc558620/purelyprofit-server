/**
 * 商家扫码点餐订单查询响应映射（纯函数，无 NestJS 依赖）。
 *
 * 数据库订单金额统一以「分」存储；商家端查询接口统一以「元」输出。
 * 计算器/格式化器由调用方注入，保证映射层无副作用、可独立测试。
 */
import type { ScanOrderPaymentStatus, ScanOrderStatus } from '@prisma/client';
import {
  computeOrderDiscountAmountFen,
  fenToYuan,
  pointsDeductAmountFen,
  toDiscountItems,
} from '../../../purely-club/scan-ordering/club-scan-ordering-order.mapper';
import type { OrderDiscountItem } from '../../../purely-club/scan-ordering/club-scan-ordering-order.mapper';
import type { ScanOrderingPriceInput } from './scan-ordering-pricing.service';
import type {
  ScanOrderingAmountSummary,
  ScanOrderingOrderAmountSummary,
  ScanOrderingOrderDetailPayload,
  ScanOrderingOrderItemSummary,
  ScanOrderingOrderListItem,
} from './scan-ordering.types';

/** 金额汇总计算函数类型（注入 ScanOrderingPricingService.calculateSummary）。 */
export type AmountSummaryCalculator = (
  input: ScanOrderingPriceInput,
) => ScanOrderingAmountSummary;

/** 取餐号格式化函数类型（注入 ScanOrderingPickupNumberService.formatPickupNumber）。 */
export type PickupNumberFormatter = (
  pickupNumber: number | null | undefined,
) => string | null;

/** 金额汇总所需的最小订单字段集合（金额均为分）。 */
export interface ScanOrderingAmountSummarySource {
  itemOriginalAmount: number;
  specificationExtraAmount: number;
  productDiscountAmount: number;
  orderDiscountAmount: number;
  taxAmount: number;
  serviceFeeAmount: number;
  paidAmount: number;
  payableAmount: number;
  marketingSnapshot: unknown;
  /** 是否手工补录单（无营销快照时按订单优惠额兜底生成优惠清单）。 */
  manualEntry?: boolean;
  /** 手工补录元数据（识别纯利宝团购/平台券面抵扣的优惠标签）。 */
  manualEntryMetadata?: unknown;
}

/** 订单列表查询 select 返回的记录形态。 */
export interface ScanOrderListItemSource extends ScanOrderingAmountSummarySource {
  id: number;
  orderNo: string;
  version: number;
  status: ScanOrderStatus;
  paymentStatus?: ScanOrderPaymentStatus;
  createdAt: Date;
  clubUserId: number | null;
  diningRoundId: string;
  remark: string | null;
  manualEntry: boolean;
  manualEntryMetadata: unknown;
  table: { name: string } | null;
  items: Array<{
    productNameSnapshot: string;
    productImageUrlSnapshot: string | null;
    quantity: number;
    unitPriceAmount: number;
    lineTotalAmount: number;
    payableLineAmount: number;
    specs: Array<{ specOptionNameSnapshot: string }>;
  }>;
  pickupNumber: number | null;
  pickupNumberStatus: ScanOrderingOrderListItem['pickupNumberStatus'];
  pickupCalledAt: Date | null;
}

/** 订单详情查询 include 返回的记录形态。 */
export interface ScanOrderDetailSource extends ScanOrderingAmountSummarySource {
  id: number;
  orderNo: string;
  version: number;
  status: ScanOrderStatus;
  paymentStatus?: ScanOrderPaymentStatus;
  createdAt: Date;
  pickupNumber: number | null;
  /** 顾客下单备注；无备注为 null（前端浏览器打印小票需要）。 */
  remark: string | null;
  manualEntry?: boolean;
  manualEntryMetadata?: unknown;
  table: { name: string; tableCode: string } | null;
  items: Array<{
    productNameSnapshot: string;
    quantity: number;
    lineTotalAmount: number;
    payableLineAmount: number;
    specs: Array<{
      specOptionNameSnapshot: string;
      extraPriceSnapshot: number;
    }>;
  }>;
  histories: Array<{
    fromStatus: string;
    toStatus: string;
    reason: string | null;
    createdAt: Date;
  }>;
}

/** 录入单平台结算渠道展示标签（团购到店 / 第三方外卖） */
const MANUAL_ENTRY_CHANNEL_LABELS: Record<string, string> = {
  meituan: '美团外卖',
  eleme: '饿了么',
  meituanVoucher: '美团团购',
  douyin: '抖音团购',
  dianping: '大众点评',
  other: '其他平台',
  chunlibao: '纯利宝团购',
};

/** 读取元数据中的非空字符串，缺失/空白返回 null。 */
const readTrimmedMetaText = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : null;

/** 提取手工补录元数据对象（非对象统一按 null 处理）。 */
const readManualEntryMeta = (
  metadata: unknown,
): Record<string, unknown> | null =>
  metadata && typeof metadata === 'object'
    ? (metadata as Record<string, unknown>)
    : null;

/**
 * 读取手工补录单的平台结算渠道值（chunlibao/meituanVoucher/...）。
 * 现金/微信/支付宝/刷卡等线下收款单不属于平台结算，不输出渠道。
 */
export const readManualEntryChannelValue = (
  manualEntry: boolean,
  metadata: unknown,
): string | null => {
  if (!manualEntry) return null;
  const meta = readManualEntryMeta(metadata);
  const paymentMethod = readTrimmedMetaText(meta?.paymentMethod);
  const diningMode = readTrimmedMetaText(meta?.diningMode);
  const isPlatformSettlement =
    paymentMethod === 'platform' ||
    diningMode === 'platform' ||
    diningMode === 'takeaway';
  if (!isPlatformSettlement) return null;
  return readTrimmedMetaText(meta?.sourceChannel);
};

/** 平台结算手工补录单的渠道展示标签（纯利宝团购/美团团购/美团外卖…）；非平台结算返回 null。 */
export const resolveManualEntryChannelLabel = (
  manualEntry: boolean,
  metadata: unknown,
): string | null => {
  const channel = readManualEntryChannelValue(manualEntry, metadata);
  return channel ? (MANUAL_ENTRY_CHANNEL_LABELS[channel] ?? channel) : null;
};

/** 手工补录单优惠标签：纯利宝团购=团购优惠，其他平台结算=券面抵扣，其余回退优惠。 */
export const resolveManualEntryDiscountLabel = (
  manualEntry: boolean,
  metadata: unknown,
): string => {
  const channel = readManualEntryChannelValue(manualEntry, metadata);
  if (channel === 'chunlibao') return '团购优惠';
  return channel !== null ? '券面抵扣' : '优惠';
};

/** 优惠清单组装入参：营销快照优先，手工补录单无快照时按订单优惠额兜底。 */
export interface OrderDiscountItemsSource extends ScanOrderingAmountSummarySource {
  marketingSnapshot: unknown;
}

/** 团购券订单优惠拆解行（纯利宝购买时固化，含会员等级折扣/活动折扣/满减/积分等） */
export interface VoucherDiscountItemMeta {
  /** 展示标签（如「会员等级折扣 8折」） */
  label: string;
  /** 优惠金额（分，正数） */
  amountFen: number;
  /** 被覆盖/失效优惠（划线项）：不计入已优惠合计 */
  isStrikethrough: boolean;
}

/** 从团购券订单 breakdownItems 快照提取优惠行（仅抵扣行，value 形如 `-¥6.6`）。 */
export const extractVoucherDiscountItemsFromBreakdown = (
  breakdownItems: unknown,
): VoucherDiscountItemMeta[] => {
  if (!Array.isArray(breakdownItems)) return [];
  const items: VoucherDiscountItemMeta[] = [];
  for (const raw of breakdownItems) {
    if (raw === null || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    if (item.isDeduction !== true) continue;
    const label = readTrimmedMetaText(item.label);
    const value = readTrimmedMetaText(item.value);
    if (!label || !value) continue;
    const matched = /^-¥(\d+(?:\.\d+)?)$/.exec(value);
    if (!matched) continue;
    const amountFen = Math.round(Number(matched[1]) * 100);
    if (!Number.isFinite(amountFen) || amountFen <= 0) continue;
    items.push({
      label,
      amountFen,
      isStrikethrough: item.isStrikethrough === true,
    });
  }
  return items;
};

/** 读取手工补录元数据中固化的团购券优惠拆解行。 */
const readVoucherDiscountItems = (
  metadata: unknown,
): VoucherDiscountItemMeta[] => {
  const meta = readManualEntryMeta(metadata);
  const raw = meta?.voucherDiscountItems;
  if (!Array.isArray(raw)) return [];
  const items: VoucherDiscountItemMeta[] = [];
  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object') continue;
    const row = entry as Record<string, unknown>;
    const label = readTrimmedMetaText(row.label);
    const amountFen =
      typeof row.amountFen === 'number' && Number.isFinite(row.amountFen)
        ? Math.round(row.amountFen)
        : 0;
    if (!label || amountFen <= 0) continue;
    items.push({
      label,
      amountFen,
      isStrikethrough: row.isStrikethrough === true,
    });
  }
  return items;
};

/**
 * 组装优惠清单：普通扫码订单取营销快照明细；
 * 手工补录单（团购券核销/平台券面抵扣）没有营销快照，按订单优惠额兜底；
 * 纯利宝团购券带购买时固化的优惠拆解（会员等级折扣/活动折扣/满减/积分），
 * 与团购优惠（套餐原价与团购价差）拆分展示，使清单合计等于已优惠。
 */
export const resolveOrderDiscountItems = (
  order: OrderDiscountItemsSource,
): OrderDiscountItem[] => {
  const marketingItems = toDiscountItems(order.marketingSnapshot);
  if (marketingItems.length > 0) return marketingItems;
  if (!order.manualEntry) return [];
  const discountFen = computeOrderDiscountAmountFen(order);
  if (discountFen <= 0) return [];
  const baseLabel = resolveManualEntryDiscountLabel(
    order.manualEntry ?? false,
    order.manualEntryMetadata,
  );
  const voucherItems = readVoucherDiscountItems(order.manualEntryMetadata);
  if (voucherItems.length === 0) {
    return [
      {
        label: baseLabel,
        amount: -fenToYuan(discountFen),
        isStrikethrough: false,
      },
    ];
  }
  const activeVoucherFen = voucherItems.reduce(
    (sum, item) => (item.isStrikethrough ? sum : sum + item.amountFen),
    0,
  );
  const baseFen = Math.max(discountFen - activeVoucherFen, 0);
  const items: OrderDiscountItem[] = [];
  if (baseFen > 0) {
    items.push({
      label: baseLabel,
      amount: -fenToYuan(baseFen),
      isStrikethrough: false,
    });
  }
  for (const item of voucherItems) {
    items.push({
      label: item.label,
      amount: -fenToYuan(item.amountFen),
      isStrikethrough: item.isStrikethrough,
    });
  }
  return items;
};

/** 读取手工补录元数据中的展示字段（缺失按 null 返回，不泄露券码/手机号） */
const readManualEntryDisplayMeta = (
  manualEntry: boolean,
  metadata: unknown,
): {
  diningMode: string | null;
  sourceChannel: string | null;
  voucherOrderNo: string | null;
} => {
  const meta = manualEntry ? readManualEntryMeta(metadata) : null;
  const sourceChannel = readManualEntryChannelValue(manualEntry, metadata);
  const voucherOrderNo = readTrimmedMetaText(meta?.voucherOrderNo);
  const diningMode = readTrimmedMetaText(meta?.diningMode);
  return { diningMode, sourceChannel, voucherOrderNo };
};

/**
 * 组装订单金额汇总输出（元）。
 *
 * 以数据库落库的 payableAmount 为权威值（含会员等级折扣 + 积分抵扣），
 * 避免 calculateSummary 漏算会员折扣（productDiscountAmount 当前已含会员折扣）
 * 或未感知积分抵扣的差异；outstandingAmount 同步按真实应付重算。
 */
export const toAmountSummary = (
  order: ScanOrderingAmountSummarySource,
  calculateSummary: AmountSummaryCalculator,
): ScanOrderingOrderAmountSummary => {
  const realPayableFen = order.payableAmount ?? 0;
  const realPaidFen = order.paidAmount ?? 0;
  return {
    ...calculateSummary({
      itemOriginalAmountCents: order.itemOriginalAmount,
      specificationExtraAmountCents: order.specificationExtraAmount,
      productDiscountAmountCents: order.productDiscountAmount,
      orderDiscountAmountCents: order.orderDiscountAmount,
      taxAmountCents: order.taxAmount,
      serviceFeeAmountCents: order.serviceFeeAmount,
      paidAmountCents: order.paidAmount,
    }),
    payableAmount: fenToYuan(realPayableFen),
    outstandingAmount: fenToYuan(Math.max(realPayableFen - realPaidFen, 0)),
    // 积分抵扣金额与优惠清单：普通订单从营销快照组装，手工补录单按订单优惠额兜底
    pointsDeductAmount: fenToYuan(
      pointsDeductAmountFen(order.marketingSnapshot),
    ),
    discountItems: resolveOrderDiscountItems(order),
  };
};

/**
 * 组装订单商品摘要列表：每条 ScanOrderItem 已带完整的(商品+规格)快照，
 * 以 1:1 方式输出，前端可在卡片里独立渲染图片、规格、数量、金额。
 */
export const toItemSummaries = (
  items: ScanOrderListItemSource['items'],
): ScanOrderingOrderItemSummary[] =>
  items.map((item) => ({
    productName: item.productNameSnapshot,
    productImageUrl: item.productImageUrlSnapshot ?? null,
    quantity: item.quantity,
    specs: (item.specs ?? []).map((spec) => spec.specOptionNameSnapshot),
    unitPrice: fenToYuan(item.unitPriceAmount ?? 0),
    lineTotalAmount: fenToYuan(item.lineTotalAmount ?? 0),
    payableLineAmount: fenToYuan(item.payableLineAmount ?? 0),
  }));

/**
 * 兼容旧前端消费的简洁文本摘要: 仅展示「商品名×数量」,不再嵌入
 * 括号规格列表,完整规格清单统一通过 items 数组下发。
 */
export const toItemSummaryText = (
  itemSummaries: ScanOrderingOrderItemSummary[],
): string =>
  itemSummaries
    .map((item) => `${item.productName}×${item.quantity}`)
    .join('、');

/** 组装商家订单列表项。 */
export const toOrderListItem = (input: {
  order: ScanOrderListItemSource;
  guestName: string;
  sessionOrderSequence: number;
  calculateSummary: AmountSummaryCalculator;
  formatPickupNumber: PickupNumberFormatter;
}): ScanOrderingOrderListItem => {
  const {
    order,
    guestName,
    sessionOrderSequence,
    calculateSummary,
    formatPickupNumber,
  } = input;
  const itemSummaries = toItemSummaries(order.items);
  const { diningMode, sourceChannel, voucherOrderNo } =
    readManualEntryDisplayMeta(order.manualEntry, order.manualEntryMetadata);
  return {
    id: order.id,
    orderNo: order.orderNo,
    version: order.version,
    itemSummary: toItemSummaryText(itemSummaries),
    items: itemSummaries,
    remark: order.remark,
    tableName:
      order.table?.name ??
      (diningMode === 'takeaway'
        ? '自取'
        : diningMode === 'platform'
          ? '外卖'
          : '-'),
    status: order.status,
    paymentStatus: order.paymentStatus,
    manualEntry: order.manualEntry,
    sourceChannel,
    voucherOrderNo,
    createdAt: order.createdAt.toISOString(),
    amountSummary: toAmountSummary(order, calculateSummary),
    guestName,
    // 字段名沿用 sessionOrderSequence 以兼容前端；语义为同一 diningRound 内的累计序号，>1 即视为加餐
    sessionOrderSequence,
    pickupNumber: order.pickupNumber,
    pickupNumberLabel: formatPickupNumber(order.pickupNumber),
    pickupNumberStatus: order.pickupNumberStatus,
    pickupCalledAt: order.pickupCalledAt?.toISOString() ?? null,
    // 兼容旧前端: 仍以首个有图片的商品作为卡片缩略图;卡片层应改用 items 数组渲染多张缩略图
    imageUrl:
      order.items.find((item) => item.productImageUrlSnapshot)
        ?.productImageUrlSnapshot ?? null,
  };
};

/** 组装订单详情商品行：原价取未扣优惠的 lineTotalAmount，应付取已扣优惠的 payableLineAmount。 */
export const toDetailItem = (
  item: ScanOrderDetailSource['items'][number],
  calculateSummary: AmountSummaryCalculator,
): ScanOrderingOrderDetailPayload['items'][number] => ({
  name: item.productNameSnapshot,
  quantity: item.quantity,
  // 单项原价小计（元,未扣商品级优惠），用于详情卡右侧展示"原价"
  lineTotalAmount: fenToYuan(item.lineTotalAmount ?? 0),
  // 行金额取已扣商品级优惠的应付金额，保证小票明细合计 = 应付合计
  amount: fenToYuan(item.payableLineAmount ?? 0),
  specs: item.specs.map((spec) => ({
    name: spec.specOptionNameSnapshot,
    extraPrice: calculateSummary({
      itemOriginalAmountCents: spec.extraPriceSnapshot,
      specificationExtraAmountCents: 0,
    }).payableAmount,
  })),
});

/** 组装订单详情状态历史行。 */
export const toDetailHistory = (
  history: ScanOrderDetailSource['histories'][number],
): ScanOrderingOrderDetailPayload['histories'][number] => ({
  fromStatus: history.fromStatus,
  toStatus: history.toStatus,
  reason: history.reason ?? '',
  createdAt: history.createdAt.toISOString(),
});

/** 组装商家订单详情响应。 */
export const toOrderDetailPayload = (input: {
  order: ScanOrderDetailSource;
  calculateSummary: AmountSummaryCalculator;
  formatPickupNumber: PickupNumberFormatter;
}): ScanOrderingOrderDetailPayload => {
  const { order, calculateSummary, formatPickupNumber } = input;
  const { sourceChannel, voucherOrderNo } = readManualEntryDisplayMeta(
    Boolean(order.manualEntry),
    order.manualEntryMetadata,
  );
  return {
    id: order.id,
    orderNo: order.orderNo,
    status: order.status,
    paymentStatus: order.paymentStatus,
    manualEntry: Boolean(order.manualEntry),
    sourceChannel,
    voucherOrderNo,
    version: order.version,
    table: order.table ?? { name: '-', tableCode: '-' },
    createdAt: order.createdAt.toISOString(),
    pickupNumber: order.pickupNumber,
    pickupNumberLabel: formatPickupNumber(order.pickupNumber),
    // 备注透传给前端小票预览/打印（浏览器通道），对齐云打印与 USB 通道的输出
    remark: order.remark ?? null,
    amountSummary: toAmountSummary(order, calculateSummary),
    items: order.items.map((item) => toDetailItem(item, calculateSummary)),
    histories: order.histories.map(toDetailHistory),
  };
};
