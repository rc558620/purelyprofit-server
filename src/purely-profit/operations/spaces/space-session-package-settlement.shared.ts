// 空间套餐结算纯逻辑：空间费毫秒口径、套餐消费父行/已付行、结账叠加与计费锁定校验
// 不依赖数据库，供结账预览、实时预览、最终结账事务与单测共用同一口径。
import { Money } from '../../../shared/money.utils';
import type { SpacePackagePolicyValue } from '../../marketing/marketing-space-package.constants';
import {
  SPACE_SESSION_PACKAGE_ERROR_CODE,
  spaceSessionPackageBadRequest,
} from './space-session-package.errors';
import { resolveSpacePackagePolicyBilling } from './space-session-package-policy.shared';
import { formatDurationLabel } from './space-session-settlement-time.shared';
import type { SpaceSessionItemRecord } from './space-sessions.types';
import {
  PACKAGE_CONSUMPTION_CATEGORY_NAME,
  PACKAGE_CONSUMPTION_ITEM_SUFFIX,
  PACKAGE_PAID_PRODUCT_NAME,
  SYS_PACKAGE_CONSUMPTION_PRODUCT_ID,
  SYS_PACKAGE_PAID_PRODUCT_ID,
  SYS_PACKAGE_SPACE_FEE_PRODUCT_ID,
} from './space-session-settlement-system-item.shared';

const SPACE_FEE_CATEGORY_NAME = '空间费用';
const FALLBACK_PACKAGE_NAME = '团购套餐';

/** 套餐结算所需会话字段（会话行/结算记录均满足） */
export interface SpacePackageSettlementSession {
  voucherOrderId?: number | null;
  packageSpacePolicy?: string | null;
  packageIncludedMinutes?: number | null;
  packageHourlyRateFen?: number | null;
  packagePaidAmountFen?: number | null;
  packageCostFen?: number | null;
  packageNameSnapshot?: string | null;
  startTime: Date;
}

/** 是否为空间套餐会话（历史普通券/无券会话新列均为空） */
export const isSpacePackageSession = (
  session: Pick<
    SpacePackageSettlementSession,
    'voucherOrderId' | 'packageSpacePolicy'
  >,
): boolean =>
  session.voucherOrderId != null || session.packageSpacePolicy != null;

/** 是否携带「团购已付」支付方式标记（套餐零应收结账时允许的免收款标识） */
export const hasPackagePaidGrouponMarker = (payload: {
  paymentMethod?: string;
  customerPaymentMethod?: string;
}): boolean =>
  payload.paymentMethod === 'groupon_voucher' ||
  payload.customerPaymentMethod === 'groupon_voucher';

/** 空间套餐会话且现场应收为 0：结账仅以团购套餐已付结清，不产生现场收款 */
export const isPackagePaidOnlyCheckout = (
  session: Pick<
    SpacePackageSettlementSession,
    'voucherOrderId' | 'packageSpacePolicy'
  >,
  totalAmount: number,
): boolean =>
  isSpacePackageSession(session) && Money.fromInputYuan(totalAmount).isZero();

const assertNonNegativeSafeInt = (value: unknown, label: string): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw spaceSessionPackageBadRequest(
      SPACE_SESSION_PACKAGE_ERROR_CODE.RULE_SNAPSHOT_INVALID,
      `${label}异常，请联系门店处理`,
    );
  }
  return value;
};

/**
 * 空间费毫秒口径计算（含时/另计规则共用，禁止套用普通计时的「最少 1 分钟」）：
 * - 超时毫秒 = max(0, checkoutAt - startTime - includedMinutes × 60000)
 * - 收费分钟 = ceil(超时毫秒 / 60000)
 * - 空间应收分 = ceil(收费分钟 × 小时费率分 / 60)
 * 恰好到点为 0；no_fee / waived 恒为 0。
 */
export const calcSpacePackageFeeFen = (params: {
  policy: SpacePackagePolicyValue;
  includedMinutes: number | null;
  hourlyRateFen: number | null;
  startTimeMs: number;
  checkoutAtMs: number;
}): { chargedMinutes: number; feeFen: number } => {
  const { policy } = params;
  if (policy !== 'included_minutes' && policy !== 'separately_timed') {
    return { chargedMinutes: 0, feeFen: 0 };
  }
  const includedMinutes =
    policy === 'included_minutes' ? (params.includedMinutes ?? 0) : 0;
  const hourlyRateFen = params.hourlyRateFen ?? 0;
  const billableMs = Math.max(
    0,
    params.checkoutAtMs - params.startTimeMs - includedMinutes * 60_000,
  );
  if (billableMs <= 0) {
    return { chargedMinutes: 0, feeFen: 0 };
  }
  const chargedMinutes = Math.ceil(billableMs / 60_000);
  const feeFen = Math.ceil((chargedMinutes * hourlyRateFen) / 60);
  return { chargedMinutes, feeFen };
};

export interface SpacePackageSettlementBreakdown {
  policy: SpacePackagePolicyValue;
  paidMoney: Money;
  costMoney: Money;
  /** 套餐真实已付金额（只结清套餐，不抵加购/空间费） */
  consumptionMoney: Money;
  spaceFeeMoney: Money;
  chargedMinutes: number;
  spaceFeeItem: SpaceSessionItemRecord | null;
  packageConsumptionItem: SpaceSessionItemRecord;
  packagePaidItem: SpaceSessionItemRecord | null;
}

const buildPackageConsumptionName = (packageName: string | null): string => {
  const trimmed = packageName?.trim() || FALLBACK_PACKAGE_NAME;
  return trimmed.endsWith(PACKAGE_CONSUMPTION_ITEM_SUFFIX)
    ? trimmed
    : `${trimmed}${PACKAGE_CONSUMPTION_ITEM_SUFFIX}`;
};

/** 解析空间套餐结算明细行与金额（后端权威，固定只从会话冻结字段计算） */
export const resolveSpacePackageSettlement = (params: {
  session: SpacePackageSettlementSession;
  checkoutAt: number;
}): SpacePackageSettlementBreakdown => {
  const { session } = params;
  const { policy, billing } = resolveSpacePackagePolicyBilling({
    spacePolicy: session.packageSpacePolicy ?? null,
    spaceIncludedMinutes: session.packageIncludedMinutes ?? null,
    spaceHourlyRateFen: session.packageHourlyRateFen ?? null,
  });
  const paidFen = assertNonNegativeSafeInt(
    session.packagePaidAmountFen,
    '套餐已付金额',
  );
  const costFen =
    session.packageCostFen === null || session.packageCostFen === undefined
      ? 0
      : assertNonNegativeSafeInt(session.packageCostFen, '套餐成本');

  const { chargedMinutes, feeFen } = calcSpacePackageFeeFen({
    policy,
    includedMinutes: billing.packageIncludedMinutes,
    hourlyRateFen: billing.hourlyRateFen,
    startTimeMs: session.startTime.getTime(),
    checkoutAtMs: params.checkoutAt,
  });

  const paidMoney = Money.fromDbCents(paidFen);
  const costMoney = Money.fromDbCents(costFen);
  const spaceFeeMoney = Money.fromDbCents(feeFen);
  const paidYuan = paidMoney.toOutputYuan();
  const spaceFeeYuan = spaceFeeMoney.toOutputYuan();

  const spaceFeeItem: SpaceSessionItemRecord | null =
    feeFen > 0
      ? {
          productId: SYS_PACKAGE_SPACE_FEE_PRODUCT_ID,
          productName:
            policy === 'included_minutes'
              ? `空间费用（超时 ${formatDurationLabel(chargedMinutes)}）`
              : `空间费用 ${formatDurationLabel(chargedMinutes)}`,
          categoryName: SPACE_FEE_CATEGORY_NAME,
          salePrice: spaceFeeYuan,
          profit: spaceFeeYuan,
          quantity: 1,
          lineTotal: spaceFeeYuan,
        }
      : null;

  const packageConsumptionItem: SpaceSessionItemRecord = {
    productId: SYS_PACKAGE_CONSUMPTION_PRODUCT_ID,
    productName: buildPackageConsumptionName(
      session.packageNameSnapshot ?? null,
    ),
    categoryName: PACKAGE_CONSUMPTION_CATEGORY_NAME,
    salePrice: paidYuan,
    profit: paidMoney.subtract(costMoney).toOutputYuan(),
    quantity: 1,
    lineTotal: paidYuan,
  };

  const packagePaidItem: SpaceSessionItemRecord | null = paidMoney.isPositive()
    ? {
        productId: SYS_PACKAGE_PAID_PRODUCT_ID,
        productName: PACKAGE_PAID_PRODUCT_NAME,
        categoryName: PACKAGE_CONSUMPTION_CATEGORY_NAME,
        salePrice: -paidYuan,
        profit: -paidYuan,
        quantity: 1,
        lineTotal: -paidYuan,
      }
    : null;

  return {
    policy,
    paidMoney,
    costMoney,
    consumptionMoney: paidMoney,
    spaceFeeMoney,
    chargedMinutes,
    spaceFeeItem,
    packageConsumptionItem,
    packagePaidItem,
  };
};

/** 结账入参中与套餐互斥的字段（预览只传计费口径，结账额外传支付/抵扣/券字段） */
export interface SpacePackageCheckoutPayloadFlags {
  timeFeeMode?: string;
  countdownFeeMode?: string;
  settlements?: Array<{ kind: string }>;
  paymentMethod?: string;
  customerPaymentMethod?: string;
  grouponCode?: string;
  grouponPlatform?: string;
  voucherCode?: string;
  voucherPlatform?: string;
  voucherFaceAmount?: number;
  platformReceivable?: number;
  platformSettledAmount?: number;
  platformFee?: number;
  settlementChannel?: string;
  settlementStatus?: string;
  activeCardId?: number | null;
}

const hasText = (value: string | undefined): boolean =>
  typeof value === 'string' && value.trim().length > 0;

/**
 * 套餐结账/预览强校验：
 * - 禁止改成其他计费模式或按一口价结算；
 * - 禁止叠加会员卡、第二张团购券、手工预付/旧平台券元数据；
 * - 储值余额仍允许用于剩余应收（由后续资产规划按余额上限夹紧）。
 */
export const assertSpacePackageCheckoutPayload = (params: {
  session: Pick<
    SpacePackageSettlementSession,
    'voucherOrderId' | 'packageSpacePolicy'
  >;
  payload: SpacePackageCheckoutPayloadFlags;
  /** 套餐零应收结账允许以 groupon_voucher 作为「团购套餐已付」标记 */
  allowPackagePaidGroupon?: boolean;
}): void => {
  if (!isSpacePackageSession(params.session)) {
    return;
  }
  const { payload } = params;
  if (
    payload.timeFeeMode === 'unit_price' ||
    payload.countdownFeeMode === 'fixed'
  ) {
    throw spaceSessionPackageBadRequest(
      SPACE_SESSION_PACKAGE_ERROR_CODE.RULE_CONFLICT_PAYMENT,
      '空间套餐已锁定计费方式，不允许按一口价结算',
    );
  }
  const hasBlockedSettlement = (payload.settlements ?? []).some(
    (item) => item.kind === 'member_card' || item.kind === 'voucher',
  );
  const hasBlockedPaymentMethod =
    payload.paymentMethod === 'groupon_voucher' ||
    payload.customerPaymentMethod === 'groupon_voucher';
  const hasBlockedVoucherFields =
    hasText(payload.grouponCode) ||
    hasText(payload.grouponPlatform) ||
    hasText(payload.voucherCode) ||
    hasText(payload.voucherPlatform) ||
    payload.voucherFaceAmount !== undefined ||
    payload.platformReceivable !== undefined ||
    payload.platformSettledAmount !== undefined ||
    payload.platformFee !== undefined ||
    payload.settlementChannel !== undefined ||
    payload.settlementStatus !== undefined;
  const hasCardBinding =
    payload.activeCardId !== null &&
    payload.activeCardId !== undefined &&
    payload.activeCardId > 0;
  if (
    hasBlockedSettlement ||
    (!params.allowPackagePaidGroupon && hasBlockedPaymentMethod) ||
    hasBlockedVoucherFields ||
    hasCardBinding
  ) {
    throw spaceSessionPackageBadRequest(
      SPACE_SESSION_PACKAGE_ERROR_CODE.RULE_CONFLICT_PAYMENT,
      '团购套餐券不支持与会员卡、团购券、手工预付或旧平台券叠加，仅储值余额可用于剩余应收',
    );
  }
};
