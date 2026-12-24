/**
 * 空间小票映射：把「销售订单 + 空间会话明细」归一为打印结构。
 *
 * 金额一律取落库数据（不按当前价 / 当前优惠重算），明细、抵扣分栏与合计共用
 * space-print-receipt.shared 的同一份归类结果。
 */
import { NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import {
  formatReceiptDateTime,
  formatReceiptDuration,
  parseSpecNames,
  resolveBillingModeLabel,
  resolvePaymentMethodLabel,
  resolveReceiptItemBucket,
  resolveReceiptSpaceFeeLabel,
  resolveSpaceFeeLabel,
  resolveTimeFeeLabel,
  stripSpecSuffix,
  TIME_BILLING_PRODUCT_ID,
} from './space-print-receipt.shared';
import type {
  SpacePrintItem,
  SpacePrintOrder,
  SpacePrintPackageItem,
} from './space-print-receipt.shared';

/** 打印映射所需的销售单形态（含门店名、退款状态、空间会话与明细）。 */
export type SpaceReceiptSaleOrder = Prisma.SaleOrderGetPayload<{
  include: {
    store: { select: { name: true } };
    refund: { select: { refundedAt: true } };
    spaceSession: {
      include: {
        space: { select: { name: true; type: { select: { name: true } } } };
        sessionItems: {
          select: {
            productId: true;
            productName: true;
            salePrice: true;
            quantity: true;
            specNames: true;
            sourceType: true;
            sourceChannel: true;
          };
        };
        packageItems: {
          select: {
            kind: true;
            productNameSnapshot: true;
            unitSnapshot: true;
            specsSnapshot: true;
            totalQuantity: true;
            sortOrder: true;
            id: true;
          };
        };
      };
    };
  };
}>;

type SpaceReceiptSession = NonNullable<SpaceReceiptSaleOrder['spaceSession']>;

type SpaceReceiptSessionItem = SpaceReceiptSession['sessionItems'][number];

/** 取首个非空文本：团购平台在销售单 / 会话预付快照间存在多套兼容字段。 */
const firstNonEmpty = (
  ...values: Array<string | null | undefined>
): string | null => {
  for (const value of values) {
    const trimmed = value?.trim();
    if (trimmed) return trimmed;
  }
  return null;
};

/** 票面支付方式所用团购平台：优先结账落库字段，回退开台/续费预付快照。 */
const resolveReceiptGrouponPlatform = (
  saleOrder: SpaceReceiptSaleOrder,
  session: SpaceReceiptSession,
): string | null =>
  firstNonEmpty(
    saleOrder.voucherPlatform,
    saleOrder.grouponPlatform,
    session.prepaidVoucherPlatform,
    session.prepaidGrouponPlatform,
  );

/** 分转元：票面所有金额都以元为单位下发。 */
const toYuan = (fen: number): number => fen / 100;

/** 各分栏金额与净额（单位：分），净额即客人本次实付。 */
interface ReceiptCentsTotals {
  renew: number;
  prepaid: number;
  selfOrder: number;
  card: number;
  voucher: number;
  packagePaid: number;
  packageConsumption: number;
  spaceFee: number;
  net: number;
}

const createCentsTotals = (): ReceiptCentsTotals => ({
  renew: 0,
  prepaid: 0,
  selfOrder: 0,
  card: 0,
  voucher: 0,
  packagePaid: 0,
  packageConsumption: 0,
  spaceFee: 0,
  net: 0,
});

/**
 * 按「角色」累加分栏与净额（同源，不会出现只冲净额不进分栏的行）。
 *
 * 抵扣行（续费/预付/自助/卡）的落库符号由结账逻辑决定（正数），历史手工单可能
 * 是负数：分栏与净额一律按绝对额统计。否则负数行会被净额扣掉，却因模板只渲染
 * 大于零的抵扣而在票面消失——客人看不出这笔钱从哪扣的。
 */
const accumulateReceiptCents = (
  items: SpaceReceiptSessionItem[],
): ReceiptCentsTotals => {
  const totals = createCentsTotals();
  for (const item of items) {
    const cents = item.salePrice * item.quantity;
    const bucket = resolveReceiptItemBucket(item);
    const deductionCents = Math.abs(cents);
    if (
      bucket === 'renew' ||
      bucket === 'prepaid' ||
      bucket === 'selfOrder' ||
      bucket === 'packagePaid'
    ) {
      totals[bucket] += deductionCents;
      totals.net -= deductionCents;
    } else if (bucket === 'card') {
      totals.card += deductionCents;
      totals.net -= deductionCents;
    } else if (bucket === 'voucher') {
      // 券面消费行计营业额（客人已在 purelyClub 付过券钱），属于本次实付的一部分
      totals.voucher += cents;
      totals.net += cents;
    } else if (bucket === 'package') {
      // 空间套餐父行：套餐已付在 purelyClub 付过，与等额已付行相消
      totals.packageConsumption += cents;
      totals.net += cents;
    } else if (bucket === 'spaceFee') {
      // 空间费用（超时/另计）：现场真实营收，与加购一样计入合计
      totals.spaceFee += cents;
      totals.net += cents;
    } else {
      // item / timeBilling：台位费是真实营收，与商品一样计入合计
      totals.net += cents;
    }
  }
  return totals;
};

/** 商品明细区：与分栏/合计共用同一归类，系统行与历史抵扣行都不进明细。 */
const mapReceiptItems = (items: SpaceReceiptSessionItem[]): SpacePrintItem[] =>
  items
    .filter((item) => resolveReceiptItemBucket(item) === 'item')
    .map((item) => {
      const specNames = parseSpecNames(item.specNames);
      return {
        // 规格另起一行展示（对齐餐饮扫码点餐小票口径），故从商品名剥离后缀避免重复
        name: specNames ? stripSpecSuffix(item.productName) : item.productName,
        quantity: item.quantity,
        unitPrice: toYuan(item.salePrice),
        subtotal: toYuan(item.salePrice * item.quantity),
        sourceType: item.sourceType,
        sourceChannel: item.sourceChannel,
        ...(specNames ? { specNames } : {}),
      };
    });

/** 台位费标签：从台位费行商品名提取（固定 / 按单价 / 2小时30分钟）。 */
const resolveSessionTimeFeeLabel = (
  items: SpaceReceiptSessionItem[],
): string => {
  const timeFeeItem = items.find(
    (item) => item.productId === TIME_BILLING_PRODUCT_ID,
  );
  return timeFeeItem ? resolveTimeFeeLabel(timeFeeItem.productName) : '';
};

/** 空间费用标签：从空间费用行商品名提取（超时 30分钟 / 30分钟）。 */
const resolveSessionSpaceFeeLabel = (
  items: SpaceReceiptSessionItem[],
): string | undefined => {
  const spaceFeeItem = items.find(
    (item) => resolveReceiptItemBucket(item) === 'spaceFee',
  );
  if (!spaceFeeItem) return undefined;
  const label = resolveSpaceFeeLabel(spaceFeeItem.productName);
  return label || undefined;
};

/** 套餐履约明细：只读展示，带分类与数量，不带价格。 */
const mapReceiptPackageItems = (
  session: SpaceReceiptSession,
): SpacePrintPackageItem[] =>
  [...(session.packageItems ?? [])]
    .sort(
      (left, right) => left.sortOrder - right.sortOrder || left.id - right.id,
    )
    .map((item) => {
      const specNames = Array.isArray(item.specsSnapshot)
        ? (item.specsSnapshot as Array<{ specOptionNameSnapshot?: unknown }>)
            .map((spec) =>
              typeof spec?.specOptionNameSnapshot === 'string'
                ? spec.specOptionNameSnapshot
                : '',
            )
            .filter((name) => name.length > 0)
        : [];
      return {
        name: item.productNameSnapshot,
        quantity: item.totalQuantity,
        kind: item.kind === 'service' ? 'service' : 'goods',
        ...(item.unitSnapshot ? { unit: item.unitSnapshot } : {}),
        ...(specNames.length > 0 ? { specNames } : {}),
      };
    });

/** 票头与空间信息（时间一律取落库值，补打时间绝不参与票面）。 */
const mapReceiptHeader = (
  saleOrder: SpaceReceiptSaleOrder,
  session: SpaceReceiptSession,
  endTime: Date,
): Pick<
  SpacePrintOrder,
  | 'orderNo'
  | 'storeName'
  | 'spaceName'
  | 'spaceType'
  | 'guestName'
  | 'guestCount'
  | 'startTimeLabel'
  | 'endTimeLabel'
  | 'startedAt'
  | 'settledAt'
  | 'durationLabel'
  | 'billingModeLabel'
  | 'hourlyRate'
  | 'timeCost'
  | 'timeFeeLabel'
  | 'note'
  | 'operatorName'
> => ({
  orderNo: saleOrder.orderNo,
  storeName: saleOrder.store.name,
  spaceName: session.space.name,
  spaceType: session.space.type.name,
  guestName: session.guestName,
  guestCount: session.guestCount,
  startTimeLabel: formatReceiptDateTime(session.startTime),
  endTimeLabel: formatReceiptDateTime(endTime),
  startedAt: session.startTime.getTime(),
  settledAt: endTime.getTime(),
  durationLabel: formatReceiptDuration(session.startTime, endTime),
  billingModeLabel: resolveBillingModeLabel(session.billingMode),
  hourlyRate: session.hourlyRate == null ? null : toYuan(session.hourlyRate),
  timeCost: toYuan(session.timeCost ?? 0),
  timeFeeLabel: resolveSessionTimeFeeLabel(session.sessionItems),
  note: saleOrder.note,
  operatorName: saleOrder.operatorNameSnapshot,
});

/** 金额区：明细小计、抵扣分栏、应付净额与支付方式。 */
const mapReceiptAmounts = (
  saleOrder: SpaceReceiptSaleOrder,
  session: SpaceReceiptSession,
  totals: ReceiptCentsTotals,
): Pick<
  SpacePrintOrder,
  | 'items'
  | 'itemsCost'
  | 'renewDeduction'
  | 'prepaidDeduction'
  | 'selfOrderDeduction'
  | 'cardDeduction'
  | 'voucherConsumption'
  | 'packageName'
  | 'packageItems'
  | 'packageSpacePolicy'
  | 'packageIncludedMinutes'
  | 'packagePaid'
  | 'spaceFee'
  | 'spaceFeeLabel'
  | 'totalAmount'
  | 'paymentMethod'
  | 'paymentMethodLabel'
> => {
  const packageSpacePolicy = session.packageSpacePolicy ?? null;
  const packageIncludedMinutes = session.packageIncludedMinutes ?? null;
  const spaceFeeLabel = resolveReceiptSpaceFeeLabel({
    policy: packageSpacePolicy,
    includedMinutes: packageIncludedMinutes,
    overtimeLabel: resolveSessionSpaceFeeLabel(session.sessionItems),
  });
  return {
    items: mapReceiptItems(session.sessionItems),
    itemsCost: toYuan(session.itemsCost),
    renewDeduction: toYuan(totals.renew),
    prepaidDeduction: toYuan(totals.prepaid),
    selfOrderDeduction: toYuan(totals.selfOrder),
    cardDeduction: toYuan(totals.card),
    voucherConsumption: toYuan(totals.voucher),
    ...(session.packageNameSnapshot
      ? { packageName: session.packageNameSnapshot }
      : {}),
    ...(session.packageItems && session.packageItems.length > 0
      ? { packageItems: mapReceiptPackageItems(session) }
      : {}),
    packageSpacePolicy,
    packageIncludedMinutes,
    packagePaid: toYuan(totals.packagePaid),
    spaceFee: toYuan(totals.spaceFee),
    ...(spaceFeeLabel ? { spaceFeeLabel } : {}),
    // 客人本次实付 = 消费 − 已付抵扣（净额），与上方抵扣金额共用同一判定源：
    // 明细打印哪些行、抵扣汇总扣哪些行、合计怎么算，必须完全一致。
    // ⚠️ 不能直接用 saleOrder.totalRevenue：该列是营业额口径，纯消费券单已
    // 把券面计入（券面是门店营收但客人已在 purelyClub 付过），用它当合计会让
    // 小票明细加总（88）与合计（276.70）对不上。
    totalAmount: toYuan(totals.net),
    paymentMethod: saleOrder.paymentMethod,
    paymentMethodLabel: resolvePaymentMethodLabel(
      saleOrder.paymentMethod,
      resolveReceiptGrouponPlatform(saleOrder, session),
    ),
  };
};

/**
 * 归一为打印结构。
 *
 * 调用方应先完成「订单存在 / 属于本店空间会话 / 已结账 / 未退款」的校验；
 * 这里保留会话缺失兜底，避免绕过校验直接映射出半成品票面。
 */
export const mapSpaceReceiptOrder = (
  saleOrder: SpaceReceiptSaleOrder,
): SpacePrintOrder => {
  const session = saleOrder.spaceSession;
  if (!session) {
    throw new NotFoundException('该销售订单不是空间结账订单，无法打印空间小票');
  }
  const endTime = session.endTime ?? saleOrder.createdAt;
  const totals = accumulateReceiptCents(session.sessionItems);
  return {
    ...mapReceiptHeader(saleOrder, session, endTime),
    ...mapReceiptAmounts(saleOrder, session, totals),
  };
};
