// 空间套餐读券：冻结快照回填、目标空间适用性、实物商品只读可履约检查、开台凭证签发
import type { Prisma } from '@prisma/client';
import { resolveAvailableStockMap } from '../../goods/inventory/inventory-stock.query';
import {
  buildSpacePackageFeeDescription,
  resolveSpacePackagePolicyLabel,
} from '../../../purely-club/shared/club-space-package.utils';
import {
  resolveSpacePackageOrderBilling,
  type SpacePackageOrderRecord,
} from './space-session-package-order.shared';
import type {
  SpaceSessionVoucherBillingConfigDto,
  SpaceSessionVoucherFeasibilityDto,
  SpaceSessionVoucherIssueDto,
  SpaceSessionVoucherPackageDto,
  SpaceSessionVoucherPackageLineDto,
} from './dto/space-session-voucher.dto';
import {
  buildSpacePackageOpenQuoteVersion,
  collectSpacePackageGoodsRequirements,
} from './space-session-package.shared';

/** 目标空间适用性读模型（与响应 DTO 结构一致，避免跨文件类型解析漂移） */
export interface SpacePackageReadApplicability {
  spaceId: number;
  applicable: boolean;
  issues: SpaceSessionVoucherIssueDto[];
}

export interface SpacePackageReadParts {
  spacePackage: SpaceSessionVoucherPackageDto;
  billing: SpaceSessionVoucherBillingConfigDto;
  openQuoteVersion: string | null;
  applicability: SpacePackageReadApplicability | null;
  feasibility: SpaceSessionVoucherFeasibilityDto;
}

const mapLine = (
  line: SpacePackageOrderRecord['spacePackageLines'][number],
  canViewCommission: boolean,
): SpaceSessionVoucherPackageLineDto => ({
  lineId: line.id,
  kind: line.kind === 'service' ? 'service' : 'goods',
  ...(line.productId !== null ? { productId: String(line.productId) } : {}),
  productName: line.productNameSnapshot,
  ...(line.unitSnapshot ? { unit: line.unitSnapshot } : {}),
  ...(line.categoryNameSnapshot
    ? { categoryName: line.categoryNameSnapshot }
    : {}),
  ...(line.imageUrlSnapshot ? { imageUrl: line.imageUrlSnapshot } : {}),
  ...(line.specSignature ? { specSignature: line.specSignature } : {}),
  ...(line.specs && line.specs.length > 0
    ? {
        specs: line.specs.map((spec) => ({
          specOptionId: String(spec.specOptionId),
          ...(spec.specGroupNameSnapshot
            ? { groupName: spec.specGroupNameSnapshot }
            : {}),
          name: spec.specOptionNameSnapshot,
          extraPriceFen: spec.extraPriceFen,
          sortOrder: spec.sortOrder,
        })),
        specNames: line.specs.map((spec) => spec.specOptionNameSnapshot),
      }
    : {}),
  quantityPerPack: line.quantityPerPack,
  purchaseQuantity: line.purchaseQuantity,
  totalQuantity: line.totalQuantity,
  unitOriginalPriceFen: line.unitOriginalPriceFen,
  lineOriginalAmountFen: line.lineOriginalAmountFen,
  ...(line.serviceMinutes !== null
    ? { serviceMinutes: line.serviceMinutes }
    : {}),
  ...(canViewCommission && line.commissionServiceId !== null
    ? { commissionServiceId: line.commissionServiceId }
    : {}),
  ...(canViewCommission && line.commissionServiceNameSnapshot
    ? { commissionServiceName: line.commissionServiceNameSnapshot }
    : {}),
  sortOrder: line.sortOrder,
});

const buildSpacePackageDto = (
  order: SpacePackageOrderRecord,
  canViewCommission: boolean,
): SpaceSessionVoucherPackageDto => {
  const { policy } = resolveSpacePackageOrderBilling(order);
  const referenceSpacePriceFen = order.spaceReferencePriceFen ?? 0;
  const lines = order.spacePackageLines.map((line) =>
    mapLine(line, canViewCommission),
  );
  const originalAmountFen = order.spacePackageLines.reduce(
    (sum, line) => sum + line.unitOriginalPriceFen * line.quantityPerPack,
    referenceSpacePriceFen,
  );
  return {
    versionId: order.packageVersionId ?? 0,
    version: order.packageVersion ?? 0,
    packageName: order.packageName ?? order.productName,
    personCount: order.personCount,
    validDays: order.validDaysSnapshot,
    spacePolicy: policy,
    spacePolicyLabel: resolveSpacePackagePolicyLabel(policy),
    feeDescription: buildSpacePackageFeeDescription({
      spacePolicy: policy,
      includedMinutes: order.spaceIncludedMinutes,
      hourlyRateFen: order.spaceHourlyRateFen,
    }),
    ...(order.spaceIncludedMinutes !== null
      ? { includedMinutes: order.spaceIncludedMinutes }
      : {}),
    ...(order.spaceHourlyRateFen !== null
      ? { hourlyRateFen: order.spaceHourlyRateFen }
      : {}),
    referenceSpacePriceFen,
    ...(order.spaceUsageNotes?.trim()
      ? { usageNotes: order.spaceUsageNotes.trim() }
      : {}),
    applicableSpaceTypes: order.spacePackageSpaceTypes.map((type) => ({
      spaceTypeId: String(type.spaceTypeId),
      name: type.spaceTypeNameSnapshot,
    })),
    originalAmountFen,
    lines,
  };
};

/** 实物商品只读可履约检查（不锁库存、不预占、不扣减） */
const buildGoodsFeasibility = async (
  db: Pick<
    Prisma.TransactionClient,
    'product' | 'custodyOrder' | 'scanOrderingMenuProduct'
  >,
  order: SpacePackageOrderRecord,
): Promise<SpaceSessionVoucherFeasibilityDto> => {
  const requirements = collectSpacePackageGoodsRequirements(
    resolveSpacePackageOrderBilling(order).lines,
  );
  if (requirements.length === 0) {
    return { feasible: true, issues: [] };
  }
  const products = await db.product.findMany({
    where: { id: { in: requirements.map((item) => item.productId) } },
    select: {
      id: true,
      storeId: true,
      stock: true,
      isActive: true,
      deletedAt: true,
    },
  });
  const productMap = new Map(products.map((product) => [product.id, product]));
  const availableStockMap = await resolveAvailableStockMap(
    db,
    order.storeId,
    products,
  );
  const issues: SpaceSessionVoucherIssueDto[] = [];
  for (const requirement of requirements) {
    const product = productMap.get(requirement.productId);
    if (
      !product ||
      product.storeId !== order.storeId ||
      product.deletedAt !== null
    ) {
      issues.push({
        kind: 'goods_unavailable',
        message: `套餐商品「${requirement.productName}」不存在或已下架，无法核销开台`,
        productId: String(requirement.productId),
        requiredQuantity: requirement.requiredQuantity,
      });
      continue;
    }
    if (!product.isActive) {
      issues.push({
        kind: 'goods_inactive',
        message: `套餐商品「${requirement.productName}」已停用，无法核销开台`,
        productId: String(requirement.productId),
        requiredQuantity: requirement.requiredQuantity,
      });
      continue;
    }
    const availableStock =
      availableStockMap.get(requirement.productId) ?? product.stock;
    if (availableStock < requirement.requiredQuantity) {
      issues.push({
        kind: 'goods_stock_shortage',
        message: `套餐商品「${requirement.productName}」库存不足：需要 ${requirement.requiredQuantity}，当前可用 ${availableStock}`,
        productId: String(requirement.productId),
        requiredQuantity: requirement.requiredQuantity,
        availableStock,
      });
    }
  }
  return { feasible: issues.length === 0, issues };
};

/** 目标空间适用性（类型与容量；空间不存在/跨店给出不可用原因） */
const buildSpaceApplicability = async (
  db: Pick<Prisma.TransactionClient, 'space'>,
  order: SpacePackageOrderRecord,
  spaceId: number,
): Promise<{
  applicability: SpacePackageReadApplicability;
  openQuoteVersion: string | null;
}> => {
  const space = await db.space.findFirst({
    where: { id: spaceId, deletedAt: null },
    select: {
      id: true,
      storeId: true,
      typeId: true,
      capacity: true,
      name: true,
      type: { select: { id: true, name: true } },
    },
  });
  if (!space || space.storeId !== order.storeId) {
    return {
      applicability: {
        spaceId,
        applicable: false,
        issues: [
          {
            kind: 'space_unavailable',
            message: '目标空间不存在、已删除或不属于当前门店',
          },
        ],
      },
      openQuoteVersion: null,
    };
  }
  const issues: SpaceSessionVoucherIssueDto[] = [];
  const allowed = order.spacePackageSpaceTypes;
  if (
    allowed.length > 0 &&
    !allowed.some((type) => type.spaceTypeId === space.typeId)
  ) {
    issues.push({
      kind: 'space_type_not_applicable',
      message: `该套餐不适用于空间类型「${space.type.name}」`,
    });
  }
  if (
    order.personCount !== null &&
    space.capacity !== null &&
    order.personCount > space.capacity
  ) {
    issues.push({
      kind: 'capacity_exceeded',
      message: `套餐到店人数 ${order.personCount} 人超过空间「${space.name}」容量 ${space.capacity} 人`,
    });
  }
  return {
    applicability: {
      spaceId,
      applicable: issues.length === 0,
      issues,
    },
    openQuoteVersion: buildSpacePackageOpenQuoteVersion({
      storeId: order.storeId,
      voucherOrderId: order.id,
      packageVersionId: order.packageVersionId,
      packageVersion: order.packageVersion,
      spaceId,
    }),
  };
};

/** 组装空间套餐读券所需的冻结回填、锁定计费、凭证与只读检查结果 */
export const buildSpacePackageReadParts = async (
  db: Pick<
    Prisma.TransactionClient,
    'product' | 'space' | 'custodyOrder' | 'scanOrderingMenuProduct'
  >,
  params: {
    order: SpacePackageOrderRecord;
    spaceId?: number;
    canViewCommission: boolean;
  },
): Promise<SpacePackageReadParts> => {
  const { order } = params;
  const { billing } = resolveSpacePackageOrderBilling(order);
  const spaceResult =
    params.spaceId !== undefined
      ? await buildSpaceApplicability(db, order, params.spaceId)
      : { applicability: null, openQuoteVersion: null };
  const feasibility = await buildGoodsFeasibility(db, order);
  return {
    spacePackage: buildSpacePackageDto(order, params.canViewCommission),
    billing: {
      billingMode: billing.billingMode,
      hourlyRateFen: billing.hourlyRateFen,
      countdownMinutes: null,
      countdownPriceFen: null,
      autoCheckout: false,
    },
    openQuoteVersion: spaceResult.openQuoteVersion,
    applicability: spaceResult.applicability,
    feasibility,
  };
};
