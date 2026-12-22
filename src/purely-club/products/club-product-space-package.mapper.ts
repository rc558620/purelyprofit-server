// C 端商品套餐类型派生与空间套餐展示快照映射（由权威版本数据推导，不按名称或数组猜测）
import { BadRequestException } from '@nestjs/common';
import { isSpacePackagePolicyValue } from '../../purely-profit/marketing/marketing-space-package.constants';
import {
  buildSpacePackageFeeDescription,
  resolveSpacePackageMaxPurchaseQuantity,
  resolveSpacePackagePolicyLabel,
} from '../shared/club-space-package.utils';
import {
  CLUB_PRODUCT_ERROR_CODE,
  clubProductError,
} from './club-products.errors';
import type {
  ClubProductPackageKind,
  ClubProductSpacePackageDto,
  ClubProductSpacePackageLineDto,
} from './dto/club-product.dto';
import type {
  ClubProductPackageVersionRecord,
  ClubProductRecord,
} from './club-products.types';

/** 由商品权威字段派生套餐类型：普通券 / 空间套餐 / 餐饮固定套餐 */
export const resolveClubProductPackageKind = (
  product: Pick<ClubProductRecord, 'type' | 'usage' | 'packageVersion'>,
): ClubProductPackageKind => {
  if (product.type !== 'voucher') {
    return 'none';
  }
  if (product.usage === 'scan_ordering') {
    return 'catering_fixed';
  }
  if (product.usage === 'space' && (product.packageVersion ?? 0) > 0) {
    return 'space_fixed';
  }
  return 'none';
};

/** 取当前商品指向的版本记录（版本号严格匹配，取不到返回 undefined） */
export const resolveClubProductPackageVersion = (
  product: ClubProductRecord,
): ClubProductPackageVersionRecord | undefined => {
  const versions = product.packageVersions ?? [];
  if (versions.length === 0) {
    return undefined;
  }
  const versionNo = product.packageVersion ?? 0;
  if (versionNo > 0) {
    return versions.find((version) => version.version === versionNo);
  }
  return undefined;
};

const mapSpacePackageLine = (
  line: NonNullable<ClubProductPackageVersionRecord['spaceLines']>[number],
  index: number,
): ClubProductSpacePackageLineDto => ({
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
      }
    : {}),
  quantityPerPack: line.quantityPerPack,
  ...(line.basePriceFen !== undefined && line.basePriceFen !== null
    ? { basePriceFen: line.basePriceFen }
    : {}),
  ...(line.specExtraAmountFen !== undefined && line.specExtraAmountFen !== null
    ? { specExtraAmountFen: line.specExtraAmountFen }
    : {}),
  unitPriceFen: line.unitPriceFen,
  ...(line.serviceMinutes !== null && line.serviceMinutes !== undefined
    ? { serviceMinutes: line.serviceMinutes }
    : {}),
  lineAmountFen: line.lineAmountFen,
  sortOrder: line.sortOrder ?? index,
});

/**
 * 将空间套餐版本快照映射为 C 端展示结构。
 * 版本缺失/用途不符/规则非法/明细为空时直接报错，禁止退化成普通券。
 */
export const mapClubProductSpacePackage = (
  version: ClubProductPackageVersionRecord | undefined,
): ClubProductSpacePackageDto => {
  if (
    !version ||
    version.usage !== 'space' ||
    !isSpacePackagePolicyValue(version.spacePolicy)
  ) {
    throw new BadRequestException(
      clubProductError(
        CLUB_PRODUCT_ERROR_CODE.RULE_PACKAGE_NOT_AVAILABLE,
        '团购套餐内容暂不可售，请稍后重试',
      ),
    );
  }
  const rawLines = version.spaceLines ?? [];
  if (rawLines.length === 0) {
    throw new BadRequestException(
      clubProductError(
        CLUB_PRODUCT_ERROR_CODE.RULE_PACKAGE_NOT_AVAILABLE,
        '团购套餐内容暂不可售，请稍后重试',
      ),
    );
  }
  const policy = version.spacePolicy;
  return {
    spacePolicy: policy,
    spacePolicyLabel: resolveSpacePackagePolicyLabel(policy),
    feeDescription: buildSpacePackageFeeDescription({
      spacePolicy: policy,
      includedMinutes: version.spaceIncludedMinutes,
      hourlyRateFen: version.spaceHourlyRateFen,
    }),
    ...(version.spaceIncludedMinutes !== null &&
    version.spaceIncludedMinutes !== undefined
      ? { includedMinutes: version.spaceIncludedMinutes }
      : {}),
    ...(version.spaceHourlyRateFen !== null &&
    version.spaceHourlyRateFen !== undefined
      ? { hourlyRateFen: version.spaceHourlyRateFen }
      : {}),
    referenceSpacePriceFen: version.spaceReferencePriceFen ?? 0,
    ...(version.spaceUsageNotes?.trim()
      ? { usageNotes: version.spaceUsageNotes.trim() }
      : {}),
    applicableSpaceTypes: (version.spaceTypes ?? []).map((type) => ({
      spaceTypeId: String(type.spaceTypeId),
      name: type.spaceTypeNameSnapshot,
    })),
    lines: rawLines.map(mapSpacePackageLine),
    originalAmountFen: version.originalAmountFen,
    maxPurchaseQuantity: resolveSpacePackageMaxPurchaseQuantity({
      spacePolicy: policy,
      lines: rawLines,
    }),
    singleUseDescription: '整券一次使用，开台时核销绑定，不可拆分',
  };
};
