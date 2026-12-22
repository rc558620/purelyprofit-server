// ─── 营销产品「DTO ⇄ 持久层」转换（纯函数，无副作用）──────────────────
//
// - MARKETING_PRODUCT_ROW_INCLUDE / toProductRow：统一「Prisma 行 → 内部
//   MarketingProductRow」口径，列表与 create/update/toggle 的返回值、以及
//   MarketingSharedService.findProductOrThrow 共用同一份映射，避免字段漂移。
// - buildProductCreateData / buildProductUpdateData：DTO → Prisma 写入数据。

import { Prisma } from '@prisma/client';
import { Money } from '../../shared/money.utils';
import {
  toNullableMediaText,
  toNullableText,
} from '../commerce/commerce.utils';
import type {
  CreateMarketingProductDto,
  UpdateMarketingProductDto,
} from './dto/marketing-product.dto';
import type {
  MarketingProductPackageItemRow,
  MarketingProductRow,
} from './marketing.types';
import type {
  MarketingProductTypeValue,
  VoucherUsageValue,
} from './marketing.utils';
import type { NormalizedProductBilling } from './marketing-products.billing';
import { mapVersionRecordToSnapshot } from './marketing-space-package.mapper';

/** 产品行统一 include：分类名 + 当前最新套餐版本（含明细与规格快照） */
export const MARKETING_PRODUCT_ROW_INCLUDE = {
  category: {
    select: {
      name: true,
    },
  },
  packageVersions: {
    orderBy: { version: 'desc' as const },
    take: 1,
    include: {
      items: {
        orderBy: [{ sortOrder: 'asc' as const }, { id: 'asc' as const }],
        include: {
          specs: {
            orderBy: [{ sortOrder: 'asc' as const }, { id: 'asc' as const }],
          },
        },
      },
      spaceLines: {
        orderBy: [{ sortOrder: 'asc' as const }, { id: 'asc' as const }],
        include: {
          specs: {
            orderBy: [{ sortOrder: 'asc' as const }, { id: 'asc' as const }],
          },
        },
      },
      spaceTypes: {
        orderBy: [{ sortOrder: 'asc' as const }, { id: 'asc' as const }],
      },
    },
  },
} satisfies Prisma.MarketingProductInclude;

/** 带分类名的产品记录（findMany / create / update 的返回类型） */
export type MarketingProductRecord = Prisma.MarketingProductGetPayload<{
  include: typeof MARKETING_PRODUCT_ROW_INCLUDE;
}>;

export function toProductRow(
  row: Exclude<MarketingProductRecord, null>,
): MarketingProductRow {
  const currentVersion =
    row.packageVersion > 0
      ? row.packageVersions?.find(
          (version) => version.version === row.packageVersion,
        )
      : undefined;
  const isSpaceFixed = row.usage === 'space' && row.packageVersion > 0;
  const spacePackage =
    isSpaceFixed && currentVersion
      ? mapVersionRecordToSnapshot(currentVersion)
      : null;
  const packageKind: MarketingProductRow['packageKind'] =
    row.usage === 'scan_ordering'
      ? 'catering_fixed'
      : isSpaceFixed
        ? 'space_fixed'
        : 'none';
  return {
    id: row.id,
    storeId: row.storeId,
    categoryId: row.categoryId,
    categoryName: row.category?.name ?? '',
    name: row.name,
    price: row.price,
    originalPrice: row.originalPrice,
    costPrice: row.costPrice,
    image: row.image,
    descriptionTitle: row.descriptionTitle,
    description: row.description,
    stock: row.stock,
    durationMinutes: row.durationMinutes,
    personCount: row.personCount,
    unit: row.unit,
    type: row.type,
    usage: row.usage === 'scan_ordering' ? 'scan_ordering' : 'space',
    packageVersion: row.packageVersion ?? 0,
    packageOriginalAmountFen: currentVersion?.originalAmountFen ?? 0,
    packageItems: mapPackageItemRows(currentVersion?.items ?? []),
    packageKind,
    spacePackage,
    validDays: row.validDays,
    billingMode: row.billingMode,
    hourlyRate: row.hourlyRate,
    countdownMinutes: row.countdownMinutes,
    countdownPrice: row.countdownPrice,
    autoCheckout: row.autoCheckout,
    // 历史行兜底：列默认 true，缺失时按「展示」处理，避免标签被静默隐藏
    showGroupBuyTag: row.showGroupBuyTag ?? true,
    isActive: row.isActive,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapPackageItemRows(
  items: MarketingProductRecord['packageVersions'][number]['items'],
): MarketingProductPackageItemRow[] {
  return items.map((item) => {
    const specs = [...item.specs]
      .sort((left, right) => left.specOptionId - right.specOptionId)
      .map((spec) => ({
        specOptionId: spec.specOptionId,
        specGroupName: spec.specGroupNameSnapshot,
        specOptionName: spec.specOptionNameSnapshot,
        extraPriceFen: spec.extraPriceFen,
        sortOrder: spec.sortOrder,
      }));
    return {
      menuProductId: item.menuProductId,
      menuProductName: item.menuProductNameSnapshot,
      imageUrl: item.imageUrlSnapshot ?? null,
      categoryName: item.categoryNameSnapshot,
      specOptionIds: specs.map((spec) => spec.specOptionId),
      specNames: specs.map((spec) => spec.specOptionName),
      specs,
      quantity: item.quantity,
      unitPriceFen: item.unitPriceFen,
      lineAmountFen: item.lineAmountFen,
      sortOrder: item.sortOrder,
    };
  });
}

/** 新增产品：金额由元转分，计费字段统一走归一化结果 */
export function buildProductCreateData(input: {
  storeId: number;
  dto: CreateMarketingProductDto;
  billing: NormalizedProductBilling;
  usage?: VoucherUsageValue;
  packageVersion?: number;
  forcedType?: MarketingProductTypeValue;
}): Prisma.MarketingProductUncheckedCreateInput {
  const { storeId, dto, billing } = input;

  return {
    storeId,
    categoryId: dto.categoryId,
    name: dto.name.trim(),
    price: Money.fromInputYuan(dto.price).toDbCents(),
    originalPrice:
      dto.originalPrice != null
        ? Money.fromInputYuan(dto.originalPrice).toDbCents()
        : null,
    costPrice:
      dto.costPrice != null
        ? Money.fromInputYuan(dto.costPrice).toDbCents()
        : null,
    image: toNullableMediaText(dto.image) ?? null,
    descriptionTitle: toNullableText(dto.descriptionTitle) ?? null,
    description: toNullableText(dto.description) ?? null,
    stock: dto.stock ?? 0,
    durationMinutes: dto.durationMinutes ?? null,
    personCount: dto.personCount ?? null,
    unit: dto.unit ?? null,
    type: input.forcedType ?? dto.type ?? 'service',
    usage: input.usage ?? 'space',
    packageVersion: input.packageVersion ?? 0,
    validDays: billing.validDays,
    billingMode: billing.billingMode,
    hourlyRate: billing.hourlyRateCents,
    countdownMinutes: billing.countdownMinutes,
    countdownPrice: billing.countdownPriceCents,
    autoCheckout: billing.autoCheckout,
    showGroupBuyTag: dto.showGroupBuyTag ?? true,
  };
}

/** 编辑产品：区分 undefined（不更新）与 null（清空） */
export function buildProductUpdateData(input: {
  dto: UpdateMarketingProductDto;
  billing: NormalizedProductBilling;
  packageVersion?: number;
}): Prisma.MarketingProductUncheckedUpdateInput {
  const { dto, billing } = input;
  const data: Prisma.MarketingProductUncheckedUpdateInput = {};

  if (dto.name !== undefined) data.name = dto.name.trim();
  if (dto.categoryId != null) data.categoryId = dto.categoryId;
  if (dto.price != null)
    data.price = Money.fromInputYuan(dto.price).toDbCents();
  if (dto.originalPrice !== undefined)
    data.originalPrice =
      dto.originalPrice != null
        ? Money.fromInputYuan(dto.originalPrice).toDbCents()
        : null;
  if (dto.costPrice !== undefined)
    data.costPrice =
      dto.costPrice != null
        ? Money.fromInputYuan(dto.costPrice).toDbCents()
        : null;
  if (dto.image !== undefined) data.image = toNullableMediaText(dto.image);
  if (dto.descriptionTitle !== undefined)
    data.descriptionTitle = toNullableText(dto.descriptionTitle);
  if (dto.description !== undefined)
    data.description = toNullableText(dto.description);
  if (dto.stock != null) data.stock = dto.stock;
  if (dto.durationMinutes !== undefined)
    data.durationMinutes = dto.durationMinutes ?? null;
  if (dto.personCount !== undefined) data.personCount = dto.personCount ?? null;
  if (dto.unit !== undefined) data.unit = dto.unit || null;
  if (dto.type !== undefined) data.type = dto.type;
  if (input.packageVersion !== undefined) {
    data.packageVersion = input.packageVersion;
  }
  // 标签开关：仅显式传入时更新，undefined 保持原值（false 也必须落库）
  if (dto.showGroupBuyTag !== undefined)
    data.showGroupBuyTag = dto.showGroupBuyTag;

  // 计费相关字段统一写入归一化结果（含脏数据清理），不再逐个判断 undefined
  data.validDays = billing.validDays;
  data.billingMode = billing.billingMode;
  data.hourlyRate = billing.hourlyRateCents;
  data.countdownMinutes = billing.countdownMinutes;
  data.countdownPrice = billing.countdownPriceCents;
  data.autoCheckout = billing.autoCheckout;

  return data;
}
