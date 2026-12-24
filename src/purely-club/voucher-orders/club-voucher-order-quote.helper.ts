// 团购券报价凭证：把本次算价绑定的商品、套餐版本、份数、人数、积分开关与金额压成确定性哈希。
import { createHash } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import type { ClubVoucherPricing } from './club-voucher-order-context.service';
import {
  CLUB_VOUCHER_ERROR_CODE,
  clubVoucherError,
} from './club-voucher-orders.errors';
import { CLUB_VOUCHER_QUOTE_CHANGED_MESSAGE } from './club-voucher-orders.constants';

/** 报价版本输入：与预计算/下单实时算价同源 */
export interface VoucherOrderQuoteVersionInput {
  storeId: number;
  productId: number;
  productPrice: number;
  packageVersionId: number | null;
  packageVersion: number;
  quantity: number;
  personCount: number;
  usePoints: boolean;
  pricing: ClubVoucherPricing;
  /** 开台计费配置（普通空间券权益随配置变化，必须绑定到报价凭证；未定义按 null 归一） */
  billingMode?: string | null;
  hourlyRate?: number | null;
  countdownMinutes?: number | null;
  countdownPrice?: number | null;
  autoCheckout?: boolean | null;
}

/** 生成确定性报价凭证：任一绑定项变化都会得到不同结果 */
export const buildVoucherOrderQuoteVersion = ({
  storeId,
  productId,
  productPrice,
  packageVersionId,
  packageVersion,
  quantity,
  personCount,
  usePoints,
  pricing,
  billingMode,
  hourlyRate,
  countdownMinutes,
  countdownPrice,
  autoCheckout,
}: VoucherOrderQuoteVersionInput): string => {
  const canonical = {
    storeId,
    productId,
    productPrice,
    packageVersionId: packageVersionId ?? 0,
    packageVersion: packageVersion ?? 0,
    quantity,
    personCount,
    usePoints,
    billingMode: billingMode ?? null,
    hourlyRate: hourlyRate ?? null,
    countdownMinutes: countdownMinutes ?? null,
    countdownPrice: countdownPrice ?? null,
    autoCheckout: autoCheckout ?? null,
    originalAmountFen: pricing.originalAmountFen,
    discountAmountFen: pricing.discountAmountFen,
    paidAmountFen: pricing.paidAmountFen,
    pointsDeductFen: pricing.pointsDeductFen,
    pointsUsed: pricing.pointsUsed,
    memberAmountFen: pricing.memberAmountFen,
    afterDiscountAmountFen: pricing.afterDiscountAmountFen,
    reduceFen: pricing.reduceFen,
    reduceRules: pricing.reduceRules.map((rule) => ({
      thresholdFen: rule.thresholdFen,
      reduceAmountFen: rule.reduceAmountFen,
    })),
    promotionDiscountFen: pricing.promotionDiscountFen,
    promotionType: pricing.promotionType,
    promotionTag: pricing.promotionTag,
    discountRate: pricing.discountRate,
    memberDiscountRate: pricing.memberDiscountRate,
    memberWins: pricing.memberWins,
  };
  const digest = createHash('sha256')
    .update(JSON.stringify(canonical))
    .digest('hex');
  return `v1:${digest}`;
};

/**
 * 校验前端回传的报价凭证与当前实时算价一致。
 * 缺失或不一致都按「报价已变化」拒绝，拦截预下单与订单落库。
 *
 * required=false 仅用于普通券（非套餐券）兼容旧版客户端：旧客户端不会回传
 * quoteVersion，空值放行；一旦回传了非空值仍按实时算价校验一致。
 */
export const assertVoucherOrderQuoteVersion = (
  provided: string | undefined,
  expected: string | undefined,
  options?: { required?: boolean },
): void => {
  if (expected === undefined) {
    return;
  }
  const normalized = provided?.trim() ?? '';
  if (normalized === '' && options?.required === false) {
    return;
  }
  if (normalized === '' || normalized !== expected) {
    throw new BadRequestException(
      clubVoucherError(
        CLUB_VOUCHER_ERROR_CODE.RULE_QUOTE_CHANGED,
        CLUB_VOUCHER_QUOTE_CHANGED_MESSAGE,
      ),
    );
  }
};
