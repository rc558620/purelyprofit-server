import {
  buildSpaceConsumptionPaymentBreakdown,
  SYNTHETIC_PAYMENT_DISPLAY,
  type SpaceConsumptionPaymentMethod,
} from './handover-space-session-payment';
import { Prisma, SalesPaymentMethod } from '@prisma/client';
import { resolveSelfOrderPairing } from '../../commerce/sales-item-pairing.utils';
import {
  CARD_DEDUCTION_PRODUCT_NAME,
  isSpacePackageConsumptionItemName,
  PACKAGE_PAID_PRODUCT_NAME,
} from '../../commerce/commerce.utils';
import {
  Money,
  calcRatioPercent,
  type MoneyDbCentsInput,
} from '../../../shared/money.utils';
import type { HandoverPaymentItemDto } from './dto/handover-shared.dto';
import {
  PAYMENT_METHOD_CONFIG,
  SPACE_RENEW_DEDUCTION_ITEM_NAME,
  isPrepaidDeductionItem,
  isSessionStartItem,
  type PaymentOrderItemSource,
  resolveOrderItemPaymentMethod,
  dbCentsToOutputYuan,
  GROUPON_VOUCHER_CUSTOMER_PAYMENT_METHOD,
  GROUPON_VOUCHER_DISPLAY,
} from './handover.shared';
import type { HandoverRecordListItemDto } from './dto/handover-records.dto';

type PaymentBucketKey =
  | SalesPaymentMethod
  | 'groupon_voucher'
  | Exclude<SpaceConsumptionPaymentMethod, SalesPaymentMethod>;

export const mapPaymentItems = (
  items: readonly PaymentOrderItemSource[],
): HandoverPaymentItemDto[] => {
  const paymentAmountMap = new Map<PaymentBucketKey, number>();
  // 空间会话消费行（台位费 / 追加点单）按实际付款来源分桶：
  // 汇总使用资金分段（单行被多笔资金覆盖时分别计入各自支付方式），
  // 明细展示使用行级收款来源索引，两者共用同一套资金到账序列。
  const paymentBreakdown = buildSpaceConsumptionPaymentBreakdown(items);
  const consumptionPaymentIndex = paymentBreakdown.index;
  const consumptionAllocations = paymentBreakdown.allocations;
  // 含空间消费行的订单：其预付款/续费抵扣行只是结算明细里的"已收款"标记，
  // 金额已随覆盖它的消费行整行计入，不能再单独累加一次（否则收款合计 > 营业额）。
  const allocatedOrderIds = new Set<number>();
  for (const item of items) {
    if (consumptionPaymentIndex.has(item.id)) {
      allocatedOrderIds.add(item.order.id);
    }
  }

  // 自助下单已在线支付商品：正向行与「 · 自助下单抵扣」行成对，均不占本班收款；
  // 按同订单 + 同名 + 金额精确配对，避免同名手动加购行被连带排除。
  const selfOrderPairing = resolveSelfOrderPairing(
    items.map((item) => ({
      productName: item.productName,
      salePrice: item.salePrice,
      quantity: item.quantity,
      orderId: item.order.id,
    })),
  );

  for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
    const item = items[itemIndex];
    if (
      selfOrderPairing.pairedPositiveIndexes.has(itemIndex) ||
      selfOrderPairing.deductionIndexes.has(itemIndex)
    ) {
      continue;
    }
    // 空间套餐已付抵扣标记：金额已由「套餐消费父行」代表（归团购桶），不重复计入
    if (
      item.productName === PACKAGE_PAID_PRODUCT_NAME &&
      item.order.spaceSession != null
    ) {
      continue;
    }
    // 会员卡抵扣行：仅作结账明细展示，实际金额已随被覆盖的消费行归入
    // 「会员卡抵扣」桶，不能当普通商品再计一次收款
    if (item.productName === CARD_DEDUCTION_PRODUCT_NAME) {
      continue;
    }
    const consumptionPayment = consumptionPaymentIndex.get(item.id);
    const isDeductionMarker =
      isPrepaidDeductionItem(item.productName) ||
      item.productName === SPACE_RENEW_DEDUCTION_ITEM_NAME;
    if (isDeductionMarker && allocatedOrderIds.has(item.order.id)) {
      continue;
    }

    const rawAmountCents = Money.fromDbCents(item.salePrice)
      .multiply(item.quantity)
      .toDbCents();
    const amountCents =
      rawAmountCents > 0 || isDeductionMarker ? Math.abs(rawAmountCents) : 0;
    if (amountCents <= 0) {
      continue;
    }

    // 空间会话消费行：按覆盖该行的真实资金分段分桶（卡抵扣 / 余额 / 现金等）
    const allocations = consumptionAllocations.get(item.id);
    if (allocations && allocations.length > 0) {
      for (const allocation of allocations) {
        if (allocation.amountCents <= 0) continue;
        const allocationBucketKey = allocation.source
          .paymentMethod as PaymentBucketKey;
        paymentAmountMap.set(
          allocationBucketKey,
          Money.fromDbCents(paymentAmountMap.get(allocationBucketKey) ?? 0)
            .add(Money.fromDbCents(allocation.amountCents))
            .toDbCents(),
        );
      }
      continue;
    }

    // 开台项（预付款 / 台位费）+ 团购顾客支付方式 → 归入团购桶
    // 扫码点餐订单（purelyClub 下单）：无论 paymentMethod 落库值为何，一律归入团购桶
    // 空间套餐消费父行：券单在 purelyClub 已在线支付 → 归入团购桶（不算本班现金实收）
    const isPackageConsumptionRow = isSpacePackageConsumptionItemName(
      item.productName,
      item.categoryName ?? undefined,
    );
    const bucketKey: PaymentBucketKey = isPackageConsumptionRow
      ? 'groupon_voucher'
      : (consumptionPayment?.paymentMethod ??
        (isSessionStartItem(item.productName) &&
        item.order.spaceSession?.prepaidCustomerPaymentMethod ===
          GROUPON_VOUCHER_CUSTOMER_PAYMENT_METHOD
          ? 'groupon_voucher'
          : item.order.scanOrder != null
            ? 'groupon_voucher' // purelyClub 扫码点餐订单统一显示"团购"
            : resolveOrderItemPaymentMethod(item)));

    paymentAmountMap.set(
      bucketKey,
      Money.fromDbCents(paymentAmountMap.get(bucketKey) ?? 0)
        .add(Money.fromDbCents(amountCents))
        .toDbCents(),
    );
  }

  return Array.from(paymentAmountMap.entries()).map(([method, amountCents]) => {
    const isGroupon = method === 'groupon_voucher';
    const isSynthetic = method === 'balance' || method === 'member_card';
    const config = isGroupon
      ? GROUPON_VOUCHER_DISPLAY
      : isSynthetic
        ? SYNTHETIC_PAYMENT_DISPLAY[method]
        : PAYMENT_METHOD_CONFIG[method as SalesPaymentMethod];
    return {
      method,
      label: config.label,
      amount: Money.fromDbCents(amountCents).toOutputYuan(),
      ratio: 0,
      color: config.color,
    };
  });
};

/**
 * 为每个收款项附加占比（ratio），消费统一封装的 calcRatioPercent。
 * ratio 语义：0-100 整数百分比，前端直接展示，无需任何转换。
 * totalYuan 应为收款金额合计（元），而非营业额。
 */
export const attachPaymentRatios = (
  items: HandoverPaymentItemDto[],
  totalYuan: number,
): HandoverPaymentItemDto[] =>
  items.map((item) => ({
    ...item,
    ratio: calcRatioPercent(item.amount, totalYuan, 0),
  }));

export const sumPaymentAmounts = (items: HandoverPaymentItemDto[]): number =>
  Money.sum(
    items.map((item) => Money.fromInputYuan(item.amount)),
  ).toOutputYuan();

/**
 * 从已结账的空间会话中计算退款金额。
 * 退款 = (prepaidAmount + renewTotal) > consumption 时的差额（退给客人的金额）。
 * 直接基于 SpaceSession 数据计算，不依赖 SaleOrder.totalRevenue 符号。
 *
 * ─── ⚠️ DO NOT 简化为仅 prepaidAmount ─────────────────────────────
 * 历史背景：BUG-1/5/7 修复前，续费会回写 session.prepaidAmount，
 * 导致"开台预付"和"续费"两个资金池混淆，产生重复抵扣。
 * 修复后 space-session-renew.service.ts 彻底移除了 prepaid* 回写，
 * 因此 prepaidAmount **仅包含开台预付款，不含续费金额**。
 * 退款必须从 sessionRenewRecords 独立累加续费，否则：
 *   - 无预付+续费场景：退款 = 0（续费溢出完全丢失）
 *   - 预付+续费混合：退款少算续费部分
 * 不要试图去掉 sessionRenewRecords 参数或改回 prepaidAmount > 0 守卫。
 */
export const computeRefundAmountFromSessions = (
  sessions: Array<{
    timeCost: MoneyDbCentsInput | null;
    itemsCost: MoneyDbCentsInput;
    prepaidAmount: MoneyDbCentsInput | null;
    sessionRenewRecords: { amount: MoneyDbCentsInput }[];
  }>,
): number => {
  let totalRefundCents = 0;

  for (const session of sessions) {
    const prepaidCents = Number(session.prepaidAmount ?? 0);
    // ─── ⚠️ DO NOT 去掉续费累加 ───────────────────────────────
    // prepaidAmount 仅含开台预付，不含续费（BUG-1/5/7 已移除续费回写）
    const renewTotalCents = session.sessionRenewRecords.reduce(
      (sum, r) => sum + Number(r.amount ?? 0),
      0,
    );
    const totalPaidCents = prepaidCents + renewTotalCents;
    if (totalPaidCents <= 0) continue;

    const consumptionCents = Money.fromDbCents(session.timeCost ?? 0)
      .add(Money.fromDbCents(session.itemsCost))
      .toDbCents();

    const refundCents = totalPaidCents - consumptionCents;
    if (refundCents > 0) {
      totalRefundCents += refundCents;
    }
  }

  return Money.fromDbCents(totalRefundCents).toOutputYuan();
};

/**
 * 本班营业额口径（交班记录列表 / 交班记录详情 / 实时交班页共用）：
 * totalRevenue = 非空间销售营收（分） + 空间会话消费与扫码点餐收入（分）。
 * 退款不在此处扣减，由详情作为独立字段展示。
 */
export const sumShiftRevenueYuan = (
  additionalRevenueCents: number,
  spaceRevenueCents: number,
): number =>
  Money.fromInputYuan(dbCentsToOutputYuan(additionalRevenueCents))
    .add(Money.fromInputYuan(dbCentsToOutputYuan(spaceRevenueCents)))
    .toOutputYuan();

/**
 * 交班退款金额合并口径：
 * 退款 = 空间会话预付/续费溢出（computeRefundAmountFromSessions）
 *      + 扫码点餐退款明细（SaleOrderRefund）。
 * 两个来源必须同时累加，任一缺失都会导致退款少算。
 */
export const computeRecordRefundAmount = (
  settledSpaceSessions: Parameters<typeof computeRefundAmountFromSessions>[0],
  scanOrderingRefunds: readonly { amount: MoneyDbCentsInput | null }[],
): number => {
  const scanOrderingRefundCents = scanOrderingRefunds.reduce(
    (sum, refund) => sum + Number(refund.amount ?? 0),
    0,
  );

  return Money.fromDbCents(scanOrderingRefundCents)
    .add(
      Money.fromInputYuan(
        computeRefundAmountFromSessions(settledSpaceSessions),
      ),
    )
    .toOutputYuan();
};

export const buildRevenueAmounts = (
  spaceRevenue: Prisma.Decimal | number | null | undefined,
  additionalRevenue: Prisma.Decimal | number | null | undefined,
  refundAmount: number,
): {
  additionalRevenueAmount: number;
  spaceRevenueAmount: number;
  refundAmount: number;
} => ({
  additionalRevenueAmount: dbCentsToOutputYuan(additionalRevenue),
  spaceRevenueAmount: dbCentsToOutputYuan(spaceRevenue),
  refundAmount,
});

export const buildRecordRevenueSummary = (
  revenueAmounts: ReturnType<typeof buildRevenueAmounts>,
  orderCount: number,
  pettyCashAmount: number,
): NonNullable<HandoverRecordListItemDto['revenueSummary']> => {
  // 营业收入 = additionalRevenue（仅非空间订单，不含负数）
  // 空间管理 = spaceRevenue（空间会话消费金额）
  // 本班营业额 = 营业收入 + 空间管理
  return {
    additionalRevenue: revenueAmounts.additionalRevenueAmount,
    spaceRevenue: revenueAmounts.spaceRevenueAmount,
    refundAmount: revenueAmounts.refundAmount,
    totalRevenue: Money.fromInputYuan(revenueAmounts.additionalRevenueAmount)
      .add(Money.fromInputYuan(revenueAmounts.spaceRevenueAmount))
      .toOutputYuan(),
    orderCount,
    pettyCache: pettyCashAmount,
  };
};
