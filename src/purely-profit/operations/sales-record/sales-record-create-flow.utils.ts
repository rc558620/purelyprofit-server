import type { FinanceCashFlowPayment } from '@prisma/client';
import { Money } from '../../../shared/money.utils';
import {
  CARD_DEDUCTION_PRODUCT_ID,
  CARD_DEDUCTION_PRODUCT_NAME,
  isDeductionItem,
  isSpacePackageConsumptionItemName,
} from '../../commerce/commerce.utils';
import { resolveSelfOrderPairing } from '../../commerce/sales-item-pairing.utils';
import type { CreateSalesRecordDto } from './dto/sales-record.dto';
import type {
  CreateSalesRecordOptions,
  PreparedSalesItem,
} from './sales-record-item-preparation.service';

/**
 * 将团购平台名称/枚举值映射到 FinanceCashFlowPayment 枚举值。
 * meituan/美团→meituan，douyin/抖音→douyin，其他平台或未知→platform。
 */
function resolveGrouponCashFlowPayment(
  grouponPlatform: string | undefined,
): string {
  if (!grouponPlatform) return 'platform';
  const normalized = grouponPlatform.trim().toLowerCase();
  if (normalized === 'meituan' || normalized.includes('美团')) return 'meituan';
  if (normalized === 'douyin' || normalized.includes('抖音')) return 'douyin';
  return 'platform';
}

const PREPAID_DEDUCTION_PRODUCT_NAMES = new Set(['预付款', '预付抵扣']);
const RENEW_DEDUCTION_PRODUCT_NAME = '续费抵扣';

const sumPreparedItemCents = (items: PreparedSalesItem[]): number =>
  items.reduce(
    (sum, item) => sum + item.salePrice.toDbCents() * item.quantity,
    0,
  );

/** 会员卡抵扣行：权益核销，不是门店现场收到的现金 */
const isCardDeductionRow = (item: PreparedSalesItem): boolean =>
  item.systemProductId === CARD_DEDUCTION_PRODUCT_ID ||
  item.productName === CARD_DEDUCTION_PRODUCT_NAME;

/** 预付款/续费抵扣行：已在开台/续费阶段收取，需区分券面还是现金 */
const isPrepaidOrRenewDeductionRow = (item: PreparedSalesItem): boolean => {
  if (
    item.systemProductId === 'SYS_PREPAID_DEDUCTION' ||
    item.systemProductId === 'SYS_RENEW_DEDUCTION'
  ) {
    return true;
  }
  if (item.systemProductId) return false;
  return (
    PREPAID_DEDUCTION_PRODUCT_NAMES.has(item.productName) ||
    item.productName === RENEW_DEDUCTION_PRODUCT_NAME
  );
};

const hasVoucherPaymentEvidence = (dto: CreateSalesRecordDto): boolean =>
  (dto.voucherFaceAmount ?? 0) > 0 ||
  Boolean(dto.voucherCode?.trim()) ||
  Boolean(dto.voucherPlatform?.trim()) ||
  Boolean(dto.grouponCode?.trim()) ||
  Boolean(dto.grouponPlatform?.trim()) ||
  dto.customerPaymentMethod === 'groupon_voucher' ||
  dto.paymentMethod === 'groupon_voucher';

/**
 * 抵扣行中由团购券覆盖的金额（分）。
 *
 * 抵扣行仅排除出消费毛额，但券面抵扣不是门店现场现金收入：
 * 若按毛额入账，现金流水会多出券面金额（如消费 90、券抵 20、实收现金 70，
 * 毛额入账 90）。手工团购券收款订单没有预付款/续费抵扣行，因此不受影响。
 */
const resolveVoucherCoveredDeductionCents = (
  preparedItems: PreparedSalesItem[],
  dto: CreateSalesRecordDto,
): number => {
  const deductionCents = sumPreparedItemCents(
    preparedItems.filter(isPrepaidOrRenewDeductionRow),
  );
  if (deductionCents <= 0 || !hasVoucherPaymentEvidence(dto)) {
    return 0;
  }
  const voucherFaceCents = Money.fromInputYuan(
    dto.voucherFaceAmount ?? 0,
  ).toDbCents();
  const coveredCents = voucherFaceCents > 0 ? voucherFaceCents : deductionCents;
  return Math.min(coveredCents, deductionCents);
};

/** 空间套餐已付行：券在 purelyClub 已在线支付，不是本班现金收入 */
const isPackageConsumptionRow = (item: PreparedSalesItem): boolean =>
  item.systemProductId === 'SYS_PACKAGE_CONSUMPTION' ||
  isSpacePackageConsumptionItemName(item.productName, item.categoryName);

/**
 * 计算商品消费总额（排除抵扣项：预付款、续费抵扣、空间套餐已付，
 * 以及自助下单已在线支付商品与抵扣行成对的两行——避免把已在线支付部分
 * 再算进本班现金收入）。空间结账时抵扣项的 salePrice 已被 Math.abs() 转正，
 * 必须通过 productName / 配对金额而非 salePrice 符号来排除。
 * P2b fix: 使用 systemProductId 优先判定抵扣项。
 */
const collectNonDeductionItems = (
  preparedItems: PreparedSalesItem[],
): PreparedSalesItem[] => {
  const selfOrderPairing = resolveSelfOrderPairing(
    preparedItems.map((item) => ({
      productName: item.productName,
      salePrice: item.salePrice.toDbCents(),
      profit: item.profit.toDbCents(),
      quantity: item.quantity,
    })),
  );
  return preparedItems.filter(
    (item, index) =>
      !isDeductionItem(item) &&
      !isCardDeductionRow(item) &&
      !selfOrderPairing.pairedPositiveIndexes.has(index) &&
      !selfOrderPairing.deductionIndexes.has(index),
  );
};

export interface CashFlowAmounts {
  /** 空间套餐已付金额（分）：单独按平台来源落账 */
  packageConsumptionCents: number;
  /** 本次现场应收消费金额（分）：按结账支付方式落账 */
  onSiteConsumptionCents: number;
}

/**
 * 解析建单财务流水的两笔金额（分）：
 * - 套餐已付单独按平台来源落账；
 * - 现场消费 = 消费毛额 - 套餐已付 - 券面抵扣 - 会员卡抵扣 - 储值余额抵扣，
 *   调用方显式传入 cashFlowAmountOverride 时以权威值为准。
 */
export function resolveCashFlowAmounts(params: {
  preparedItems: PreparedSalesItem[];
  dto: CreateSalesRecordDto;
  balancePaidAmountCents?: number;
  cashFlowAmountOverride?: number;
}): CashFlowAmounts {
  const nonDeductionItems = collectNonDeductionItems(params.preparedItems);
  const grossConsumptionCents = sumPreparedItemCents(nonDeductionItems);
  const packageConsumptionCents = sumPreparedItemCents(
    nonDeductionItems.filter(isPackageConsumptionRow),
  );
  const cardDeductionCents = sumPreparedItemCents(
    params.preparedItems.filter(isCardDeductionRow),
  );
  const balancePaidCents = Math.max(0, params.balancePaidAmountCents ?? 0);
  const voucherCoveredDeductionCents = resolveVoucherCoveredDeductionCents(
    params.preparedItems,
    params.dto,
  );
  const fallbackOnSiteConsumptionCents = Math.max(
    0,
    grossConsumptionCents -
      packageConsumptionCents -
      voucherCoveredDeductionCents -
      cardDeductionCents -
      balancePaidCents,
  );
  const onSiteConsumptionCents =
    params.cashFlowAmountOverride !== undefined
      ? Math.max(
          0,
          Money.fromInputYuan(params.cashFlowAmountOverride).toDbCents(),
        )
      : fallbackOnSiteConsumptionCents;

  return { packageConsumptionCents, onSiteConsumptionCents };
}

/**
 * 解析现场消费财务流水的支付渠道。
 *
 * 团购券与手工补录的 platform（平台结算）均不在 FinanceCashFlowPayment 枚举内，
 * 统一按平台来源映射：美团系→meituan、抖音→douyin、其余→platform。
 */
export function resolveCashFlowPayment(
  dto: CreateSalesRecordDto,
  options?: CreateSalesRecordOptions,
): FinanceCashFlowPayment {
  const isGroupon =
    dto.paymentMethod === 'groupon_voucher' ||
    dto.customerPaymentMethod === 'groupon_voucher';
  const manualEntryPlatformChannel = options?.manualEntry?.sourceChannel;
  return (
    isGroupon || dto.paymentMethod === 'platform'
      ? resolveGrouponCashFlowPayment(
          manualEntryPlatformChannel ?? dto.grouponPlatform,
        )
      : dto.paymentMethod
  ) as FinanceCashFlowPayment;
}
