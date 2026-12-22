// 团购券订单空间套餐冻结快照 → C 端订单详情 DTO 映射（不暴露成本、提成与内部备注）
import { BadRequestException } from '@nestjs/common';
import { isSpacePackagePolicyValue } from '../../purely-profit/marketing/marketing-space-package.constants';
import {
  buildSpacePackageFeeDescription,
  resolveSpacePackagePolicyLabel,
} from '../shared/club-space-package.utils';
import {
  CLUB_VOUCHER_ERROR_CODE,
  clubVoucherError,
} from './club-voucher-orders.errors';
import type {
  ClubVoucherOrderSpacePackageDto,
  ClubVoucherOrderSpacePackageLineDto,
} from './dto/club-voucher-order-response.dto';

/** 订单冻结空间套餐行的最小读模型（查询白名单裁剪后的字段） */
export interface VoucherOrderSpacePackageRow {
  spacePolicy?: string | null;
  spaceIncludedMinutes?: number | null;
  spaceHourlyRateFen?: number | null;
  spaceReferencePriceFen?: number | null;
  spaceUsageNotes?: string | null;
  spacePackageLines?: Array<{
    kind: string;
    productId: number | null;
    productNameSnapshot: string;
    unitSnapshot: string | null;
    categoryNameSnapshot: string | null;
    imageUrlSnapshot: string | null;
    specSignature?: string | null;
    quantityPerPack: number;
    purchaseQuantity: number;
    totalQuantity: number;
    basePriceFen?: number | null;
    specExtraAmountFen?: number | null;
    unitOriginalPriceFen: number;
    lineOriginalAmountFen: number;
    serviceMinutes: number | null;
    sortOrder: number;
    specs?: Array<{
      specOptionId: number;
      specGroupNameSnapshot: string | null;
      specOptionNameSnapshot: string;
      extraPriceFen: number;
      sortOrder: number;
    }> | null;
  }> | null;
  spacePackageSpaceTypes?: Array<{
    spaceTypeId: number;
    spaceTypeNameSnapshot: string;
  }> | null;
}

const mapSpacePackageLine = (
  line: NonNullable<VoucherOrderSpacePackageRow['spacePackageLines']>[number],
): ClubVoucherOrderSpacePackageLineDto => ({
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
  ...(line.basePriceFen !== undefined && line.basePriceFen !== null
    ? { basePriceFen: line.basePriceFen }
    : {}),
  ...(line.specExtraAmountFen !== undefined && line.specExtraAmountFen !== null
    ? { specExtraAmountFen: line.specExtraAmountFen }
    : {}),
  unitPriceFen: line.unitOriginalPriceFen,
  lineAmountFen: line.lineOriginalAmountFen,
  ...(line.serviceMinutes !== null
    ? { serviceMinutes: line.serviceMinutes }
    : {}),
  sortOrder: line.sortOrder,
});

/**
 * 组装订单详情空间套餐冻结快照。
 *
 * 订单已标记为 space_fixed（存在套餐版本）但冻结规则/明细缺失时直接报错，
 * 不能静默降级为普通券展示；调用方仅在 packageKind=space_fixed 时调用。
 */
export const buildVoucherOrderSpacePackageDto = (
  order: VoucherOrderSpacePackageRow,
): ClubVoucherOrderSpacePackageDto => {
  if (!isSpacePackagePolicyValue(order.spacePolicy)) {
    throw new BadRequestException(
      clubVoucherError(
        CLUB_VOUCHER_ERROR_CODE.RULE_PACKAGE_NOT_AVAILABLE,
        '套餐内容信息异常，请联系门店处理',
      ),
    );
  }
  const rows = order.spacePackageLines ?? [];
  if (rows.length === 0) {
    throw new BadRequestException(
      clubVoucherError(
        CLUB_VOUCHER_ERROR_CODE.RULE_PACKAGE_NOT_AVAILABLE,
        '套餐内容信息缺失，请联系门店处理',
      ),
    );
  }
  const policy = order.spacePolicy;
  const referenceSpacePriceFen = order.spaceReferencePriceFen ?? 0;
  const lines = rows.map(mapSpacePackageLine);
  const originalAmountFen = rows.reduce(
    (sum, line) => sum + line.unitOriginalPriceFen * line.quantityPerPack,
    referenceSpacePriceFen,
  );
  return {
    spacePolicy: policy,
    spacePolicyLabel: resolveSpacePackagePolicyLabel(policy),
    feeDescription: buildSpacePackageFeeDescription({
      spacePolicy: policy,
      includedMinutes: order.spaceIncludedMinutes,
      hourlyRateFen: order.spaceHourlyRateFen,
    }),
    ...(order.spaceIncludedMinutes !== null &&
    order.spaceIncludedMinutes !== undefined
      ? { includedMinutes: order.spaceIncludedMinutes }
      : {}),
    ...(order.spaceHourlyRateFen !== null &&
    order.spaceHourlyRateFen !== undefined
      ? { hourlyRateFen: order.spaceHourlyRateFen }
      : {}),
    referenceSpacePriceFen,
    ...(order.spaceUsageNotes?.trim()
      ? { usageNotes: order.spaceUsageNotes.trim() }
      : {}),
    applicableSpaceTypes: (order.spacePackageSpaceTypes ?? []).map((type) => ({
      spaceTypeId: String(type.spaceTypeId),
      name: type.spaceTypeNameSnapshot,
    })),
    lines,
    originalAmountFen,
  };
};
