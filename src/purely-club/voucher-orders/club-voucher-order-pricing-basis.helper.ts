// 团购券下单定价依据快照（JSON 仅作审计追溯）：餐饮套餐 / 空间套餐各一套冻结口径。
import type { Prisma } from '@prisma/client';
import type { ClubVoucherPricing } from './club-voucher-order-context.service';
import type { ClubVoucherPackageSnapshot } from './club-voucher-order-package.helper';
import {
  resolveSpacePackageCostFen,
  type ClubVoucherSpacePackageSnapshot,
} from './club-voucher-order-space-package.helper';

interface VoucherProductPriceSnapshot {
  price: number;
  originalPrice: number | null;
  costPrice: number | null;
}

const buildPricingAmountFields = (
  pricing: ClubVoucherPricing,
  product: VoucherProductPriceSnapshot,
): Record<string, unknown> => ({
  priceFen: product.price,
  originalPriceFen: product.originalPrice,
  costPriceFen: product.costPrice,
  memberAmountFen: pricing.memberAmountFen,
  originalAmountFen: pricing.originalAmountFen,
  discountAmountFen: pricing.discountAmountFen,
  paidAmountFen: pricing.paidAmountFen,
  pointsDeductFen: pricing.pointsDeductFen,
  pointsUsed: pricing.pointsUsed,
  promotionDiscountFen: pricing.promotionDiscountFen,
  reduceFen: pricing.reduceFen,
  promotionType: pricing.promotionType,
  promotionTag: pricing.promotionTag,
  discountRate: pricing.discountRate,
  memberDiscountRate: pricing.memberDiscountRate,
});

/** 餐饮固定套餐定价依据快照 */
export const buildCateringPricingBasisSnapshot = (params: {
  product: VoucherProductPriceSnapshot;
  packageSnapshot: ClubVoucherPackageSnapshot;
  pricing: ClubVoucherPricing;
  quantity: number;
  personCount: number;
}): Prisma.InputJsonValue =>
  ({
    usage: 'scan_ordering',
    packageVersionId: params.packageSnapshot.versionId,
    packageVersion: params.packageSnapshot.version,
    packageOriginalAmountFen: params.packageSnapshot.originalAmountFen,
    validDaysSnapshot: params.packageSnapshot.validDays,
    personCount: params.personCount,
    quantity: params.quantity,
    ...buildPricingAmountFields(params.pricing, params.product),
  }) as Prisma.InputJsonValue;

/** 空间套餐定价依据快照（冻结空间规则与计费口径；核心事实同时落在订单列与子表） */
export const buildSpacePricingBasisSnapshot = (params: {
  product: VoucherProductPriceSnapshot;
  spacePackageSnapshot: ClubVoucherSpacePackageSnapshot;
  pricing: ClubVoucherPricing;
  quantity: number;
  personCount: number;
}): Prisma.InputJsonValue =>
  ({
    usage: 'space',
    packageVersionId: params.spacePackageSnapshot.versionId,
    packageVersion: params.spacePackageSnapshot.version,
    packageOriginalAmountFen: params.spacePackageSnapshot.originalAmountFen,
    spacePolicy: params.spacePackageSnapshot.spacePolicy,
    spaceIncludedMinutes: params.spacePackageSnapshot.includedMinutes,
    spaceHourlyRateFen: params.spacePackageSnapshot.hourlyRateFen,
    spaceReferencePriceFen: params.spacePackageSnapshot.referenceSpacePriceFen,
    spacePackageCostFen: resolveSpacePackageCostFen({
      snapshot: params.spacePackageSnapshot,
      purchaseQuantity: params.quantity,
      explicitPackCostFen: params.product.costPrice,
    }),
    validDaysSnapshot: params.spacePackageSnapshot.validDays,
    personCount: params.personCount,
    quantity: params.quantity,
    ...buildPricingAmountFields(params.pricing, params.product),
  }) as Prisma.InputJsonValue;
