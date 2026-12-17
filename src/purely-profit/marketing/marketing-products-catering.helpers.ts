// 餐饮固定套餐营销商品的纯计算辅助（金额计算/版本触发/有效字段合并）
import { BadRequestException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { Money } from '../../shared/money.utils';
import { toNullableText } from '../commerce/commerce.utils';
import type { AuthenticatedUser } from '../auth/strategies/jwt.strategy';
import type { UpdateMarketingProductDto } from './dto/marketing-product.dto';
import type { NormalizedProductBilling } from './marketing-products.billing';
import { buildProductUpdateData } from './marketing-products.mapper';
import type { NormalizedPackageItemSnapshot } from './marketing-package.validator';
import type { MarketingProductRow } from './marketing.types';

const CLEAN_CATERING_BILLING: Omit<NormalizedProductBilling, 'validDays'> = {
  billingMode: 'items',
  hourlyRateCents: null,
  countdownMinutes: null,
  countdownPriceCents: null,
  autoCheckout: false,
};

export function buildCateringBilling(
  validDays: number | null,
): NormalizedProductBilling {
  return { ...CLEAN_CATERING_BILLING, validDays };
}

export function resolveCreatedByStaffId(
  user: AuthenticatedUser,
  storeId: number,
): number | null {
  const membership = user.currentMembership;
  return membership?.storeId === storeId ? membership.staffId : null;
}

export function sumPackageLineAmountsFen(
  items: ReadonlyArray<NormalizedPackageItemSnapshot>,
): number {
  return Money.sum(
    items.map((item) => Money.fromDbCents(item.lineAmountFen)),
  ).toDbCents();
}

export function assertCateringPackageListable(
  isActive: boolean,
  items: ReadonlyArray<NormalizedPackageItemSnapshot>,
  priceFen: number,
  originalAmountFen: number,
): void {
  if (isActive && items.length === 0) {
    throw new BadRequestException(
      '套餐明细为空，无法上架；请至少选择一道菜品或先下架商品',
    );
  }
  if (items.length > 0 && priceFen > originalAmountFen) {
    throw new BadRequestException('套餐售价不得高于套餐菜品原价合计');
  }
}

export interface CateringEffectiveFields {
  priceYuan: number;
  originalPriceYuan: number | null;
  priceFen: number;
  originalPriceFen: number | null;
  costPriceFen: number | null;
  name: string;
  description: string | null;
  personCount: number | null;
  validDays: number | null;
}

export function shouldCreateCateringVersion(
  dto: UpdateMarketingProductDto,
): boolean {
  return (
    dto.packageItems !== undefined ||
    dto.name !== undefined ||
    dto.description !== undefined ||
    dto.personCount !== undefined ||
    dto.validDays !== undefined ||
    dto.price !== undefined ||
    dto.originalPrice !== undefined ||
    dto.costPrice !== undefined
  );
}

export function resolveCateringEffectiveFields(
  product: MarketingProductRow,
  dto: UpdateMarketingProductDto,
): CateringEffectiveFields {
  const priceYuan =
    dto.price != null
      ? dto.price
      : Money.fromDbCents(product.price).toOutputYuan();
  const originalPriceYuan =
    dto.originalPrice !== undefined
      ? dto.originalPrice
      : product.originalPrice != null
        ? Money.fromDbCents(product.originalPrice).toOutputYuan()
        : null;
  const costPriceFen =
    dto.costPrice !== undefined
      ? dto.costPrice != null
        ? Money.fromInputYuan(dto.costPrice).toDbCents()
        : null
      : product.costPrice;
  return {
    priceYuan,
    originalPriceYuan,
    priceFen: Money.fromInputYuan(priceYuan).toDbCents(),
    originalPriceFen:
      originalPriceYuan != null
        ? Money.fromInputYuan(originalPriceYuan).toDbCents()
        : null,
    costPriceFen,
    name: dto.name !== undefined ? dto.name.trim() : product.name,
    description:
      dto.description !== undefined
        ? (toNullableText(dto.description) ?? null)
        : product.description,
    personCount:
      dto.personCount !== undefined
        ? (dto.personCount ?? null)
        : product.personCount,
    validDays:
      dto.validDays !== undefined ? (dto.validDays ?? null) : product.validDays,
  };
}

export function buildCateringUpdateData(
  dto: UpdateMarketingProductDto,
  effective: CateringEffectiveFields,
  packageVersion: number | undefined,
): Prisma.MarketingProductUncheckedUpdateInput {
  const billing = buildCateringBilling(effective.validDays);
  const data = buildProductUpdateData({ dto, billing, packageVersion });
  return {
    ...data,
    type: 'voucher',
    usage: 'scan_ordering',
    durationMinutes: null,
    billingMode: 'items',
    hourlyRate: null,
    countdownMinutes: null,
    countdownPrice: null,
    autoCheckout: false,
  };
}
