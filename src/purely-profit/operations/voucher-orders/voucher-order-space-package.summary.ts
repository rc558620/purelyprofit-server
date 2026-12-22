// 商家端券单列表空间套餐摘要构建：packageKind 由权威字段派生，明细由服务层批量加载传入
import { isSpacePackagePolicyValue } from '../../marketing/marketing-space-package.constants';
import {
  buildSpacePackageFeeDescription,
  resolveSpacePackagePolicyLabel,
} from '../../../purely-club/shared/club-space-package.utils';
import { resolveVoucherOrderPackageKind } from '../../../purely-club/voucher-orders/club-voucher-order-space-package.helper';
import type {
  VoucherOrderSpacePackageSummaryDto,
  VoucherOrderSpacePackageSummaryLineDto,
} from './dto/voucher-order-space-package-summary.dto';
import type { VoucherOrderManageListRow } from './voucher-order-management.helper';

export type VoucherOrderPackageKind = 'none' | 'space_fixed' | 'catering_fixed';

export interface VoucherOrderSpacePackageLineRow {
  voucherOrderId: number;
  kind: string;
  productNameSnapshot: string;
  unitSnapshot: string | null;
  quantityPerPack: number;
  purchaseQuantity: number;
  totalQuantity: number;
  serviceMinutes: number | null;
  specs?: Array<{ specOptionNameSnapshot: string }> | null;
}

type PackageKindSource = Pick<
  VoucherOrderManageListRow,
  | 'id'
  | 'usage'
  | 'packageVersionId'
  | 'packageVersion'
  | 'packageName'
  | 'spacePolicy'
  | 'spaceIncludedMinutes'
  | 'spaceHourlyRateFen'
  | 'spaceReferencePriceFen'
>;

/** 列表行派生套餐类型（权威口径：usage + 冻结版本） */
export const resolveListItemPackageKind = (
  row: PackageKindSource,
): VoucherOrderPackageKind => resolveVoucherOrderPackageKind(row);

/** 判断该行是否需要批量加载空间套餐冻结明细 */
export const needsSpacePackageLineSummary = (row: PackageKindSource): boolean =>
  resolveListItemPackageKind(row) === 'space_fixed';

const mapSummaryLine = (
  line: VoucherOrderSpacePackageLineRow,
): VoucherOrderSpacePackageSummaryLineDto => ({
  kind: line.kind === 'service' ? 'service' : 'goods',
  productName: line.productNameSnapshot,
  unit: line.unitSnapshot,
  quantityPerPack: line.quantityPerPack,
  purchaseQuantity: line.purchaseQuantity,
  totalQuantity: line.totalQuantity,
  serviceMinutes: line.serviceMinutes,
  ...(line.specs && line.specs.length > 0
    ? { specNames: line.specs.map((spec) => spec.specOptionNameSnapshot) }
    : {}),
});

/** 构建空间套餐摘要（仅 space_fixed 返回；其余为 null） */
export const buildListSpacePackageSummary = (
  row: PackageKindSource,
  lines: readonly VoucherOrderSpacePackageLineRow[],
): VoucherOrderSpacePackageSummaryDto | null => {
  if (resolveListItemPackageKind(row) !== 'space_fixed') {
    return null;
  }
  const policy = isSpacePackagePolicyValue(row.spacePolicy)
    ? row.spacePolicy
    : null;
  return {
    version: row.packageVersion ?? null,
    spacePolicy: policy,
    spacePolicyLabel: policy ? resolveSpacePackagePolicyLabel(policy) : null,
    feeDescription: policy
      ? buildSpacePackageFeeDescription({
          spacePolicy: policy,
          includedMinutes: row.spaceIncludedMinutes,
          hourlyRateFen: row.spaceHourlyRateFen,
        })
      : null,
    includedMinutes: row.spaceIncludedMinutes ?? null,
    hourlyRateFen: row.spaceHourlyRateFen ?? null,
    referenceSpacePriceFen: row.spaceReferencePriceFen ?? null,
    lines: lines.map(mapSummaryLine),
  };
};
