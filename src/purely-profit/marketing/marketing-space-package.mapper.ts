// 空间套餐快照映射：Prisma 版本行 → 快照、快照 → 响应 DTO
import type { Prisma } from '@prisma/client';
import type { MarketingProductSpacePackageDto } from './dto/marketing-product-space-package.dto';
import type {
  NormalizedSpacePackageLineSnapshot,
  NormalizedSpacePackageSnapshot,
} from './marketing-space-package.validator';
import {
  SPACE_PACKAGE_POLICY_VALUES,
  type SpacePackagePolicyValue,
} from './marketing-space-package.constants';

/** 版本查询 include 口径（空间套餐行与适用空间类型） */
export const MARKETING_SPACE_PACKAGE_VERSION_INCLUDE = {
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
} satisfies Prisma.MarketingProductPackageVersionInclude;

export type MarketingSpacePackageVersionRecord =
  Prisma.MarketingProductPackageVersionGetPayload<{
    include: typeof MARKETING_SPACE_PACKAGE_VERSION_INCLUDE;
  }>;

const coercePolicy = (value: string | null): SpacePackagePolicyValue | null =>
  value !== null &&
  (SPACE_PACKAGE_POLICY_VALUES as readonly string[]).includes(value)
    ? (value as SpacePackagePolicyValue)
    : null;

/** 由版本行还原空间套餐快照；非空间套餐版本（无空间规则）返回 null */
export const mapVersionRecordToSnapshot = (
  record: MarketingSpacePackageVersionRecord,
): NormalizedSpacePackageSnapshot | null => {
  const policy = coercePolicy(record.spacePolicy);
  if (!policy) return null;
  const lines: NormalizedSpacePackageLineSnapshot[] = record.spaceLines.map(
    (line) => ({
      kind: line.kind === 'service' ? 'service' : 'goods',
      lineKey: line.lineKey,
      productId: line.productId,
      productNameSnapshot: line.productNameSnapshot,
      unitSnapshot: line.unitSnapshot,
      categoryNameSnapshot: line.categoryNameSnapshot,
      imageUrlSnapshot: line.imageUrlSnapshot,
      specSignature: line.specSignature ?? '',
      quantityPerPack: line.quantityPerPack,
      basePriceFen: line.basePriceFen ?? line.unitPriceFen,
      specExtraAmountFen: line.specExtraAmountFen ?? 0,
      unitPriceFen: line.unitPriceFen,
      unitCostFen: line.unitCostFen,
      serviceMinutes: line.serviceMinutes,
      commissionServiceId: line.commissionServiceId,
      commissionServiceNameSnapshot: line.commissionServiceNameSnapshot,
      lineAmountFen: line.lineAmountFen,
      sortOrder: line.sortOrder,
      specs: (line.specs ?? []).map((spec) => ({
        specOptionId: spec.specOptionId,
        specGroupNameSnapshot: spec.specGroupNameSnapshot,
        specOptionNameSnapshot: spec.specOptionNameSnapshot,
        extraPriceFen: spec.extraPriceFen,
        sortOrder: spec.sortOrder,
      })),
    }),
  );
  return {
    spacePolicy: policy,
    includedMinutes: record.spaceIncludedMinutes,
    hourlyRateFen: record.spaceHourlyRateFen,
    referenceSpacePriceFen: record.spaceReferencePriceFen ?? 0,
    usageNotes: record.spaceUsageNotes,
    applicableSpaceTypes: record.spaceTypes.map((type) => ({
      spaceTypeId: type.spaceTypeId,
      spaceTypeNameSnapshot: type.spaceTypeNameSnapshot,
    })),
    lines,
    originalAmountFen: record.originalAmountFen,
  };
};

/** 快照 → 营销商品响应 DTO（金额单位：分，保持显式后缀） */
export const mapSpacePackageSnapshotToDto = (
  snapshot: NormalizedSpacePackageSnapshot,
): MarketingProductSpacePackageDto => ({
  spacePolicy: snapshot.spacePolicy,
  ...(snapshot.includedMinutes !== null
    ? { includedMinutes: snapshot.includedMinutes }
    : {}),
  ...(snapshot.hourlyRateFen !== null
    ? { hourlyRateFen: snapshot.hourlyRateFen }
    : {}),
  referenceSpacePriceFen: snapshot.referenceSpacePriceFen,
  ...(snapshot.usageNotes ? { usageNotes: snapshot.usageNotes } : {}),
  applicableSpaceTypes: snapshot.applicableSpaceTypes.map((type) => ({
    spaceTypeId: String(type.spaceTypeId),
    name: type.spaceTypeNameSnapshot,
  })),
  lines: snapshot.lines.map((line) => ({
    kind: line.kind,
    ...(line.productId !== null ? { productId: String(line.productId) } : {}),
    productName: line.productNameSnapshot,
    ...(line.unitSnapshot ? { unit: line.unitSnapshot } : {}),
    ...(line.categoryNameSnapshot
      ? { categoryName: line.categoryNameSnapshot }
      : {}),
    ...(line.imageUrlSnapshot ? { imageUrl: line.imageUrlSnapshot } : {}),
    ...(line.specSignature ? { specSignature: line.specSignature } : {}),
    ...(line.specs.length > 0
      ? {
          specOptionIds: line.specs.map((spec) => String(spec.specOptionId)),
          specs: line.specs.map((spec) => ({
            specOptionId: String(spec.specOptionId),
            ...(spec.specGroupNameSnapshot
              ? { groupName: spec.specGroupNameSnapshot }
              : {}),
            name: spec.specOptionNameSnapshot,
            extraPriceFen: spec.extraPriceFen,
            sortOrder: spec.sortOrder,
          })),
        }
      : {}),
    quantityPerPack: line.quantityPerPack,
    basePriceFen: line.basePriceFen,
    specExtraAmountFen: line.specExtraAmountFen,
    unitPriceFen: line.unitPriceFen,
    ...(line.unitCostFen !== null ? { unitCostFen: line.unitCostFen } : {}),
    ...(line.serviceMinutes !== null
      ? { serviceMinutes: line.serviceMinutes }
      : {}),
    ...(line.commissionServiceId !== null
      ? { commissionServiceId: String(line.commissionServiceId) }
      : {}),
    ...(line.commissionServiceNameSnapshot
      ? { commissionServiceName: line.commissionServiceNameSnapshot }
      : {}),
    lineAmountFen: line.lineAmountFen,
    sortOrder: line.sortOrder,
  })),
  originalAmountFen: snapshot.originalAmountFen,
});
