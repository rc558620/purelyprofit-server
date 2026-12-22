// 空间套餐券单冻结快照读取面：Prisma include、行归一、规则与锁定计费解析
import { Prisma } from '@prisma/client';
import type { SpacePackagePolicyValue } from '../../marketing/marketing-space-package.constants';
import {
  assertSpacePackageFrozenLinesValid,
  resolveSpacePackagePolicyBilling,
  type SpacePackageFrozenLine,
  type SpacePackageLockedBilling,
} from './space-session-package.shared';

/** 券单冻结快照查询面（含明细与适用空间类型） */
export const SPACE_PACKAGE_ORDER_INCLUDE = {
  spacePackageLines: {
    orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
    include: {
      specs: {
        orderBy: [{ sortOrder: 'asc' as const }, { id: 'asc' as const }],
      },
    },
  },
  spacePackageSpaceTypes: {
    orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
  },
} satisfies Prisma.ClubVoucherOrderInclude;

export type SpacePackageOrderRecord = Prisma.ClubVoucherOrderGetPayload<{
  include: typeof SPACE_PACKAGE_ORDER_INCLUDE;
}>;

/** 将冻结券单行归一为共享类型 */
export const toSpacePackageFrozenLines = (
  order: SpacePackageOrderRecord,
): SpacePackageFrozenLine[] =>
  order.spacePackageLines.map((line) => ({
    id: line.id,
    kind: line.kind,
    productId: line.productId,
    productNameSnapshot: line.productNameSnapshot,
    unitSnapshot: line.unitSnapshot,
    categoryNameSnapshot: line.categoryNameSnapshot,
    imageUrlSnapshot: line.imageUrlSnapshot,
    specSignature: line.specSignature ?? '',
    quantityPerPack: line.quantityPerPack,
    basePriceFen: line.basePriceFen ?? line.unitOriginalPriceFen,
    specExtraAmountFen: line.specExtraAmountFen ?? 0,
    specs: (line.specs ?? []).map((spec) => ({
      specOptionId: spec.specOptionId,
      specGroupNameSnapshot: spec.specGroupNameSnapshot,
      specOptionNameSnapshot: spec.specOptionNameSnapshot,
      extraPriceFen: spec.extraPriceFen,
      sortOrder: spec.sortOrder,
    })),
    purchaseQuantity: line.purchaseQuantity,
    totalQuantity: line.totalQuantity,
    unitOriginalPriceFen: line.unitOriginalPriceFen,
    unitCostFen: line.unitCostFen,
    lineOriginalAmountFen: line.lineOriginalAmountFen,
    serviceMinutes: line.serviceMinutes,
    commissionServiceId: line.commissionServiceId,
    commissionServiceNameSnapshot: line.commissionServiceNameSnapshot,
    sortOrder: line.sortOrder,
  }));

/** 校验套餐冻结快照，返回规则、锁定计费与冻结行 */
export const resolveSpacePackageOrderBilling = (
  order: SpacePackageOrderRecord,
): {
  policy: SpacePackagePolicyValue;
  billing: SpacePackageLockedBilling;
  lines: SpacePackageFrozenLine[];
} => {
  const { policy, billing } = resolveSpacePackagePolicyBilling(order);
  const lines = toSpacePackageFrozenLines(order);
  assertSpacePackageFrozenLinesValid(lines);
  return { policy, billing, lines };
};
