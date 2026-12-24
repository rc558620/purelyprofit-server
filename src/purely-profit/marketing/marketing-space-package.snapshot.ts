// 非餐饮空间套餐快照编排：按门店数据校验空间规则与库存、生成不可变快照、快照还原草稿（金额：分）
import { BadRequestException } from '@nestjs/common';
import { SPACE_PACKAGE_POLICY_LABELS } from './marketing-space-package.constants';
import { buildLineSnapshot } from './marketing-space-package.line-snapshot';
import type {
  NormalizedSpacePackageSnapshot,
  SpacePackageLineDraft,
  SpacePackagePolicyDraft,
  SpacePackageStoreData,
} from './marketing-space-package.types';

/** 按门店数据校验并生成空间套餐快照（商品取本店售价/成本，提成服务只取名称） */
export const buildSpacePackageSnapshot = (params: {
  storeId: number;
  policy: SpacePackagePolicyDraft;
  lines: SpacePackageLineDraft[];
  store: SpacePackageStoreData;
  requireActiveProducts: boolean;
  /** 已有快照复检时允许保留历史已停用或已软删除的提成服务关联；新配置保存默认严格拒绝 */
  allowInactiveCommissionServices?: boolean;
}): NormalizedSpacePackageSnapshot => {
  const { storeId, policy, lines, store } = params;
  if (lines.length === 0) {
    throw new BadRequestException('套餐内容至少需要 1 行商品或服务');
  }
  const applicableSpaceTypes = resolveApplicableSpaceTypes(
    storeId,
    policy,
    store,
  );
  assertStoreHasUsableSpace(storeId, policy, store, applicableSpaceTypes);
  const lineRules = {
    requireActiveProducts: params.requireActiveProducts,
    requireActiveCommissionServices:
      params.allowInactiveCommissionServices !== true,
  };
  const snapshotLines = lines.map((line, index) =>
    buildLineSnapshot(line, index, store, lineRules),
  );
  // 同一商品不同规格需按商品 ID 汇总总需求量再比对可用库存，避免拆分规格绕过校验
  const requiredGoodsByProduct = new Map<
    number,
    { productName: string; requiredQuantity: number }
  >();
  lines.forEach((line, index) => {
    if (line.kind !== 'goods' || line.productId === null) return;
    const existing = requiredGoodsByProduct.get(line.productId);
    if (existing) {
      existing.requiredQuantity += line.quantityPerPack;
      return;
    }
    requiredGoodsByProduct.set(line.productId, {
      productName: snapshotLines[index].productNameSnapshot,
      requiredQuantity: line.quantityPerPack,
    });
  });
  for (const [productId, required] of requiredGoodsByProduct) {
    const availableStock = store.availableStock?.get(productId);
    if (
      availableStock !== undefined &&
      availableStock < required.requiredQuantity
    ) {
      throw new BadRequestException(
        `套餐商品「${required.productName}」可用库存不足：需要 ${required.requiredQuantity}，当前可用 ${availableStock}`,
      );
    }
  }
  const originalAmountFen =
    snapshotLines.reduce((sum, line) => sum + line.lineAmountFen, 0) +
    policy.referenceSpacePriceFen;
  if (!Number.isSafeInteger(originalAmountFen)) {
    throw new BadRequestException('套餐参考原价超出系统可表示范围');
  }
  return {
    spacePolicy: policy.spacePolicy,
    includedMinutes: policy.includedMinutes,
    hourlyRateFen: policy.hourlyRateFen,
    referenceSpacePriceFen: policy.referenceSpacePriceFen,
    usageNotes: policy.usageNotes,
    applicableSpaceTypes,
    lines: snapshotLines,
    originalAmountFen,
  };
};

const resolveApplicableSpaceTypes = (
  storeId: number,
  policy: SpacePackagePolicyDraft,
  store: SpacePackageStoreData,
): Array<{ spaceTypeId: number; spaceTypeNameSnapshot: string }> => {
  const result: Array<{ spaceTypeId: number; spaceTypeNameSnapshot: string }> =
    [];
  for (const id of policy.applicableSpaceTypeIds) {
    const type = store.spaceTypes.get(id);
    if (!type || type.storeId !== storeId) {
      throw new BadRequestException(
        '适用空间类型包含不存在或不属于当前门店的类型',
      );
    }
    result.push({ spaceTypeId: type.id, spaceTypeNameSnapshot: type.name });
  }
  return result;
};

const assertStoreHasUsableSpace = (
  storeId: number,
  policy: SpacePackagePolicyDraft,
  store: SpacePackageStoreData,
  applicableSpaceTypes: Array<{ spaceTypeId: number }>,
): void => {
  if (store.spaceTypes.size === 0) {
    throw new BadRequestException(
      '当前门店尚未配置空间类型与空间，请先在空间管理中添加空间后再配置团购套餐',
    );
  }
  const allowedTypeIds =
    applicableSpaceTypes.length > 0
      ? new Set(applicableSpaceTypes.map((item) => item.spaceTypeId))
      : null;
  const hasUsableSpace = store.spaces.some(
    (space) =>
      space.storeId === storeId &&
      (allowedTypeIds === null || allowedTypeIds.has(space.typeId)),
  );
  if (!hasUsableSpace) {
    const policyLabel = SPACE_PACKAGE_POLICY_LABELS[policy.spacePolicy];
    throw new BadRequestException(
      `当前门店没有可用于「${policyLabel}」套餐的空间（适用空间类型下无可用空间），请先在空间管理中添加或调整空间`,
    );
  }
};

/** 由已落库快照还原为草稿，供编辑/上架重新校验复用同一套规则 */
export const toSpacePackageDrafts = (
  snapshot: NormalizedSpacePackageSnapshot,
): { policy: SpacePackagePolicyDraft; lines: SpacePackageLineDraft[] } => {
  const policy: SpacePackagePolicyDraft = {
    spacePolicy: snapshot.spacePolicy,
    includedMinutes: snapshot.includedMinutes,
    hourlyRateFen: snapshot.hourlyRateFen,
    referenceSpacePriceFen: snapshot.referenceSpacePriceFen,
    usageNotes: snapshot.usageNotes,
    applicableSpaceTypeIds: snapshot.applicableSpaceTypes.map(
      (item) => item.spaceTypeId,
    ),
  };
  const lines: SpacePackageLineDraft[] = snapshot.lines.map((line, index) => ({
    kind: line.kind,
    productId: line.productId,
    serviceName: line.kind === 'service' ? line.productNameSnapshot : null,
    serviceUnit: line.kind === 'service' ? line.unitSnapshot : null,
    specOptionIds:
      line.kind === 'goods'
        ? line.specs.map((spec) => spec.specOptionId).sort((a, b) => a - b)
        : [],
    quantityPerPack: line.quantityPerPack,
    referencePriceFen: line.kind === 'service' ? line.unitPriceFen : null,
    serviceMinutes: line.serviceMinutes,
    commissionServiceId: line.commissionServiceId,
    firstIndex: index,
  }));
  return { policy, lines };
};

/** 校验套餐售价为正且不高于每份参考原价合计 */
export const assertSpacePackagePriceWithinOriginal = (
  priceFen: number,
  originalAmountFen: number,
  message = '套餐售价不得高于每份参考原价合计',
): void => {
  if (priceFen <= 0) {
    throw new BadRequestException('套餐售价必须大于 0');
  }
  if (priceFen > originalAmountFen) {
    throw new BadRequestException(message);
  }
};
