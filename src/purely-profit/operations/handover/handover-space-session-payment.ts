import { SalesPaymentMethod } from '@prisma/client';
import { Money } from '../../../shared/money.utils';
import {
  CARD_DEDUCTION_PRODUCT_NAME,
  isSpacePackageConsumptionItemName,
  PACKAGE_PAID_PRODUCT_NAME,
  SELF_ORDER_DEDUCTION_PRODUCT_NAME,
  SPACE_FEE_NAME_RE,
  TABLE_FEE_NAME_RE,
} from '../../commerce/commerce.utils';
import {
  GROUPON_VOUCHER_CUSTOMER_PAYMENT_METHOD,
  GROUPON_VOUCHER_DISPLAY,
  PAYMENT_METHOD_CONFIG,
  SPACE_RENEW_DEDUCTION_ITEM_NAME,
  buildGrouponLabel,
  isPrepaidDeductionItem,
} from './handover.constants';
import type { PaymentOrderItemSource } from './handover-order-row.types';
import { resolveSelfOrderPairing } from '../../commerce/sales-item-pairing.utils';

/** 支付方式汇总视角下的空间会话（最小字段集） */
type PaymentSpaceSession = NonNullable<
  PaymentOrderItemSource['order']['spaceSession']
>;

/**
 * 空间会话消费行（台位费 / 追加点单）的「实际付款来源」解析。
 * 资金按到账顺序（预付 → 续费 → 卡抵扣 → 余额 → 结账补收）冲抵消费行
 * （台位费优先，自助下单专款专用不参与），明细取覆盖完成该行的资金，
 * 汇总按每行实际覆盖的资金分段分桶。仅空间会话订单命中。
 */

/** 「商品名 · 自助下单抵扣」行后缀：自助下单已在线支付商品的冲减行 */
const SELF_ORDER_DEDUCTION_SUFFIX = ` · ${SELF_ORDER_DEDUCTION_PRODUCT_NAME}`;

/** 消费行支付来源：真实支付方式 + 多资产核销合成方式（储值余额 / 会员卡抵扣） */
export type SpaceConsumptionPaymentMethod =
  | SalesPaymentMethod
  | 'balance'
  | 'member_card';

/** 合成支付方式的展示配置（交班支付汇总与明细共用） */
export const SYNTHETIC_PAYMENT_DISPLAY: Record<
  'balance' | 'member_card',
  { label: string; color: string }
> = {
  balance: { label: '余额', color: '#f59e0b' },
  member_card: { label: '会员卡抵扣', color: '#6366f1' },
};

export interface SpaceConsumptionPaymentSource {
  paymentMethod: SpaceConsumptionPaymentMethod;
  /** 团购券平台（仅团购券支付方式有值） */
  grouponPlatform: string | null;
  /** 团购券码（仅团购券支付方式有值） */
  grouponCode: string | null;
  paymentLabel: string;
  paymentColor: string;
}

/** saleOrderItem.id → 该消费行的实际付款来源 */
export type SpaceConsumptionPaymentIndex = ReadonlyMap<
  number,
  SpaceConsumptionPaymentSource
>;

/** 单行消费被多笔资金共同覆盖时的分段归属（支付汇总按分段累加） */
export interface SpaceConsumptionFundingAllocation {
  amountCents: number;
  source: SpaceConsumptionPaymentSource;
}

/** saleOrderItem.id → 覆盖该行的资金分段 */
export type SpaceConsumptionPaymentAllocationIndex = ReadonlyMap<
  number,
  SpaceConsumptionFundingAllocation[]
>;

/** 一笔到账资金 */
type FundingEntry = {
  amountCents: number;
  paymentMethod: SpaceConsumptionPaymentMethod;
  grouponPlatform: string | null;
  grouponCode: string | null;
};

const isSelfOrderDeductionRow = (productName: string): boolean =>
  productName.endsWith(SELF_ORDER_DEDUCTION_SUFFIX);

const isDeductionRow = (productName: string): boolean =>
  isPrepaidDeductionItem(productName) ||
  productName === SPACE_RENEW_DEDUCTION_ITEM_NAME ||
  productName === PACKAGE_PAID_PRODUCT_NAME ||
  productName === CARD_DEDUCTION_PRODUCT_NAME ||
  isSelfOrderDeductionRow(productName);

const isPriorityChargeRow = (productName: string): boolean =>
  TABLE_FEE_NAME_RE.test(productName) || SPACE_FEE_NAME_RE.test(productName);

const toPaymentMethod = (
  raw: string | null | undefined,
  fallback: SalesPaymentMethod,
): SalesPaymentMethod =>
  raw && raw in PAYMENT_METHOD_CONFIG ? (raw as SalesPaymentMethod) : fallback;

/** 逐行金额（分）：salePrice（分）× quantity */
const lineAmountCents = (item: PaymentOrderItemSource): number =>
  Money.fromDbCents(item.salePrice).multiply(item.quantity).toDbCents();

const toPaymentSource = (fund: FundingEntry): SpaceConsumptionPaymentSource => {
  if (
    fund.paymentMethod === 'balance' ||
    fund.paymentMethod === 'member_card'
  ) {
    const display = SYNTHETIC_PAYMENT_DISPLAY[fund.paymentMethod];
    return {
      paymentMethod: fund.paymentMethod,
      grouponPlatform: null,
      grouponCode: null,
      paymentLabel: display.label,
      paymentColor: display.color,
    };
  }
  const isGroupon = fund.paymentMethod === SalesPaymentMethod.groupon_voucher;
  return {
    paymentMethod: fund.paymentMethod,
    grouponPlatform: fund.grouponPlatform,
    grouponCode: fund.grouponCode,
    paymentLabel: isGroupon
      ? buildGrouponLabel(fund.grouponPlatform)
      : PAYMENT_METHOD_CONFIG[fund.paymentMethod].label,
    paymentColor: isGroupon
      ? GROUPON_VOUCHER_DISPLAY.color
      : PAYMENT_METHOD_CONFIG[fund.paymentMethod].color,
  };
};

/** 续费记录按续费时间升序（先到账先冲抵） */
const sortRenewRecords = (
  records: PaymentSpaceSession['sessionRenewRecords'],
): typeof records =>
  [...records].sort((left, right) => {
    const leftAt = Number(left.renewedAt ?? 0);
    const rightAt = Number(right.renewedAt ?? 0);
    return leftAt === rightAt ? 0 : leftAt - rightAt;
  });

/**
 * 构建资金到账序列：开台预付 → 续费（按时间）→ 会员卡抵扣 → 储值余额 → 结账补收。
 * checkoutFundCents 为结账时通过普通渠道补收的金额（消费 − 已付 − 卡 − 余额，可能为 0）。
 */
const buildFundingEntries = (
  session: PaymentSpaceSession,
  order: PaymentOrderItemSource['order'],
  checkout: {
    cardCents: number;
    balanceCents: number;
    checkoutFundCents: number;
  },
): FundingEntry[] => {
  const entries: FundingEntry[] = [];

  const prepaidCents = Math.max(Number(session.prepaidAmount ?? 0), 0);
  if (prepaidCents > 0) {
    const isGrouponPrepaid =
      session.prepaidCustomerPaymentMethod ===
      GROUPON_VOUCHER_CUSTOMER_PAYMENT_METHOD;
    const paymentMethod = isGrouponPrepaid
      ? SalesPaymentMethod.groupon_voucher
      : toPaymentMethod(session.prepaidPaymentMethod, order.paymentMethod);
    entries.push({
      amountCents: prepaidCents,
      paymentMethod,
      grouponPlatform: isGrouponPrepaid ? session.prepaidGrouponPlatform : null,
      grouponCode: isGrouponPrepaid ? session.prepaidGrouponCode : null,
    });
  }

  for (const record of sortRenewRecords(session.sessionRenewRecords ?? [])) {
    const amountCents = Math.max(Number(record.amount ?? 0), 0);
    if (amountCents <= 0) continue;
    const paymentMethod = toPaymentMethod(
      record.paymentMethod,
      order.paymentMethod,
    );
    const isGroupon = paymentMethod === SalesPaymentMethod.groupon_voucher;
    entries.push({
      amountCents,
      paymentMethod,
      grouponPlatform: isGroupon ? record.grouponPlatform : null,
      grouponCode: isGroupon ? record.grouponCode : null,
    });
  }

  if (checkout.cardCents > 0) {
    entries.push({
      amountCents: checkout.cardCents,
      paymentMethod: 'member_card',
      grouponPlatform: null,
      grouponCode: null,
    });
  }

  if (checkout.balanceCents > 0) {
    entries.push({
      amountCents: checkout.balanceCents,
      paymentMethod: 'balance',
      grouponPlatform: null,
      grouponCode: null,
    });
  }

  if (checkout.checkoutFundCents > 0) {
    const isGroupon =
      order.paymentMethod === SalesPaymentMethod.groupon_voucher;
    entries.push({
      amountCents: checkout.checkoutFundCents,
      paymentMethod: order.paymentMethod,
      grouponPlatform: null,
      grouponCode: isGroupon ? order.grouponCode : null,
    });
  }

  return entries;
};

/** 单个空间会话订单内的消费行按支付方式归属 */
const assignOrderGroup = (
  group: PaymentOrderItemSource[],
  index: Map<number, SpaceConsumptionPaymentSource>,
  allocations: Map<number, SpaceConsumptionFundingAllocation[]>,
): void => {
  const items = [...group].sort((left, right) => left.id - right.id);
  const session = items[0].order.spaceSession;
  if (!session) return;

  // 自助下单商品行：由客人在线支付、且结算时已生成抵扣行冲减，
  // 属于专款专用，不参与资金冲抵（保持现状展示）。按同订单 + 同名 + 金额精确配对，
  // 同名手动加购行仍正常参与结算资金冲抵。
  const selfOrderPairing = resolveSelfOrderPairing(
    items.map((item) => ({
      productName: item.productName,
      salePrice: item.salePrice,
      quantity: item.quantity,
      orderId: item.order.id,
    })),
  );

  const candidates = items.filter(
    (item, index) =>
      !selfOrderPairing.pairedPositiveIndexes.has(index) &&
      !selfOrderPairing.deductionIndexes.has(index) &&
      !isDeductionRow(item.productName) &&
      // 空间套餐消费父行代表券单已付（购券时在线支付），不占用本次结账资金；
      // 只有现场加购与空间费用参与结算资金冲抵。
      !isSpacePackageConsumptionItemName(
        item.productName,
        item.categoryName ?? undefined,
      ),
  );
  // 冲抵顺序：台位费/空间费用优先，其余（追加点单）按落库顺序
  const ordered = [
    ...candidates.filter((item) => isPriorityChargeRow(item.productName)),
    ...candidates.filter((item) => !isPriorityChargeRow(item.productName)),
  ];
  if (ordered.length === 0) return;

  // 行金额只算一次：同一行先参与「消费总额累加」，再参与「资金冲抵循环」，
  // 原实现两处各算一遍（每次都要走 Money.fromDbCents + multiply），
  // 在满台次/大班次下是纯重复的 Decimal 开销。
  const lineCentsById = new Map<number, number>();
  const resolveLineCents = (item: PaymentOrderItemSource): number => {
    const cached = lineCentsById.get(item.id);
    if (cached !== undefined) {
      return cached;
    }
    const cents = Math.max(lineAmountCents(item), 0);
    lineCentsById.set(item.id, cents);
    return cents;
  };

  const consumptionCents = ordered.reduce(
    (sum, item) => sum + resolveLineCents(item),
    0,
  );
  const paidCents =
    Math.max(Number(session.prepaidAmount ?? 0), 0) +
    (session.sessionRenewRecords ?? []).reduce(
      (sum, record) => sum + Math.max(Number(record.amount ?? 0), 0),
      0,
    );
  const cardCents = Math.max(Number(items[0].order.cardDeductAmount ?? 0), 0);
  const balanceCents = Math.max(
    Number(items[0].order.balancePaidAmount ?? 0),
    0,
  );
  const funds = buildFundingEntries(session, items[0].order, {
    cardCents,
    balanceCents,
    checkoutFundCents: Math.max(
      consumptionCents - paidCents - cardCents - balanceCents,
      0,
    ),
  });

  let fundIndex = 0;
  let fundRemainCents = funds.length > 0 ? funds[0].amountCents : 0;
  const advanceFund = (): void => {
    fundIndex += 1;
    fundRemainCents =
      fundIndex < funds.length ? funds[fundIndex].amountCents : 0;
  };

  for (const item of ordered) {
    let remainingCents = resolveLineCents(item);
    let covering: FundingEntry | null = funds[fundIndex] ?? null;
    const portions: SpaceConsumptionFundingAllocation[] = [];

    while (remainingCents > 0 && fundIndex < funds.length) {
      if (fundRemainCents <= 0) {
        advanceFund();
        continue;
      }
      const fund = funds[fundIndex];
      const takeCents = Math.min(fundRemainCents, remainingCents);
      portions.push({
        amountCents: takeCents,
        source: toPaymentSource(fund),
      });
      fundRemainCents -= takeCents;
      remainingCents -= takeCents;
      covering = fund;
      if (fundRemainCents <= 0) {
        advanceFund();
      }
    }

    // 资金耗尽（理论上不会发生，结账补收资金必然覆盖剩余消费）→ 回退结账支付方式
    const fallback: FundingEntry = {
      amountCents: 0,
      paymentMethod: item.order.paymentMethod,
      grouponPlatform: null,
      grouponCode: null,
    };
    if (remainingCents > 0) {
      const fallbackSource = toPaymentSource(fallback);
      portions.push({ amountCents: remainingCents, source: fallbackSource });
      covering = fallback;
    }
    index.set(item.id, toPaymentSource(covering ?? fallback));
    allocations.set(item.id, portions);
  }
};

/**
 * 构建消费行的资金归属结果：
 * - index：每行一个主要/收尾付款来源，供交班明细支付列展示；
 * - allocations：每行按实际覆盖资金拆分的金额分段，供支付方式金额汇总精确分桶。
 */
export const buildSpaceConsumptionPaymentBreakdown = (
  items: readonly PaymentOrderItemSource[],
): {
  index: SpaceConsumptionPaymentIndex;
  allocations: SpaceConsumptionPaymentAllocationIndex;
} => {
  const groups = new Map<number, PaymentOrderItemSource[]>();
  for (const item of items) {
    if (!item.order.spaceSession) continue;
    const group = groups.get(item.order.id) ?? [];
    group.push(item);
    groups.set(item.order.id, group);
  }

  const index = new Map<number, SpaceConsumptionPaymentSource>();
  const allocations = new Map<number, SpaceConsumptionFundingAllocation[]>();
  for (const [, group] of groups) {
    assignOrderGroup(group, index, allocations);
  }
  return { index, allocations };
};

/**
 * 构建「消费行 → 实际付款来源」索引，供交班明细展示与支付方式金额汇总共用，
 * 保证两处口径完全一致。
 */
export const buildSpaceConsumptionPaymentIndex = (
  items: readonly PaymentOrderItemSource[],
): SpaceConsumptionPaymentIndex =>
  buildSpaceConsumptionPaymentBreakdown(items).index;
