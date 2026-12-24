// 非餐饮空间商品（含空间套餐）营销写路径的纯计算辅助（金额计算/版本触发/有效字段合并）
import { BadRequestException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { Money } from '../../shared/money.utils';
import { toNullableText } from '../commerce/commerce.utils';
import type {
  CreateMarketingProductDto,
  UpdateMarketingProductDto,
} from './dto/marketing-product.dto';
import type { NormalizedProductBilling } from './marketing-products.billing';
import { buildProductUpdateData } from './marketing-products.mapper';
import type { MarketingProductRow } from './marketing.types';

const CLEAN_SPACE_PACKAGE_BILLING: Omit<NormalizedProductBilling, 'validDays'> =
  {
    billingMode: 'items',
    hourlyRateCents: null,
    countdownMinutes: null,
    countdownPriceCents: null,
    autoCheckout: false,
  };

/** 空间套餐商品的计费字段：套餐权益由券单快照锁定，不再用商品级计费配置 */
export function buildSpacePackageBilling(
  validDays: number | null,
): NormalizedProductBilling {
  return { ...CLEAN_SPACE_PACKAGE_BILLING, validDays };
}

export interface SpaceEffectiveFields {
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

/** 合并 PATCH 入参与现有商品字段，得到本次保存后的有效字段 */
export function resolveSpaceEffectiveFields(
  product: MarketingProductRow,
  dto: UpdateMarketingProductDto,
): SpaceEffectiveFields {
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

/**
 * 普通团购券 → 空间套餐转换前保护：
 * 已售未履约的普通券若缺少计费配置快照，转为套餐后旧券会按套餐默认配置开台；
 * 这类商品必须先等待旧券核销/退款完成后再转换。
 */
export async function assertNoLegacyUnfulfilledVoucherOrders(
  db: Pick<Prisma.TransactionClient, 'clubVoucherOrder'>,
  productId: number,
  now: Date = new Date(),
): Promise<void> {
  const legacyCount = await db.clubVoucherOrder.count({
    where: {
      productId,
      usage: 'space',
      packageVersionId: null,
      billingModeSnapshot: null,
      OR: [{ packageVersion: null }, { packageVersion: 0 }],
      AND: [
        {
          OR: [
            { status: { in: ['unpaid', 'pending'] } },
            {
              status: 'used',
              usedSessionId: null,
              usedScanOrderId: null,
            },
          ],
        },
        {
          // 已过期券读券/退款均不可用，不再阻塞商品转换
          OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
        },
      ],
    },
  });
  if (legacyCount > 0) {
    throw new BadRequestException(
      '该商品仍有缺少历史计费配置的未履约普通团购券，暂不能转为团购套餐；请等待已售券核销或退款完成后再转换',
    );
  }
}

/** 读取 PATCH 入参中的原始空间套餐字段（区分未传与显式传 null） */
export function readRawSpacePackage(
  dto: CreateMarketingProductDto | UpdateMarketingProductDto,
): unknown {
  return (dto as { spacePackage?: unknown }).spacePackage;
}

/** 修改内容/售价/成本/有效期/人数/名称等均需要生成新的不可变版本 */
export function shouldCreateSpaceVersion(
  dto: UpdateMarketingProductDto,
): boolean {
  return (
    dto.spacePackage !== undefined ||
    dto.name !== undefined ||
    dto.description !== undefined ||
    dto.personCount !== undefined ||
    dto.validDays !== undefined ||
    dto.price !== undefined ||
    dto.originalPrice !== undefined ||
    dto.costPrice !== undefined
  );
}

/** 构建空间套餐商品更新数据：固定为 voucher + space，清理无关计费字段 */
export function buildSpacePackageUpdateData(
  dto: UpdateMarketingProductDto,
  effective: SpaceEffectiveFields,
  packageVersion?: number,
): Prisma.MarketingProductUncheckedUpdateInput {
  const billing = buildSpacePackageBilling(effective.validDays);
  const data = buildProductUpdateData({ dto, billing, packageVersion });
  return {
    ...data,
    type: 'voucher',
    usage: 'space',
    durationMinutes: null,
    billingMode: 'items',
    hourlyRate: null,
    countdownMinutes: null,
    countdownPrice: null,
    autoCheckout: false,
  };
}
