// 非餐饮空间套餐券：购券时读取空间套餐版本快照、校验限购与当前可履约性，
// 并生成订单冻结明细/适用空间类型/成本口径（快照之后不依赖现售模板重建）。
import { BadRequestException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import {
  MARKETING_SPACE_PACKAGE_MAX_TOTAL_QUANTITY,
  isSpacePackagePolicyValue,
  type SpacePackagePolicyValue,
} from '../../purely-profit/marketing/marketing-space-package.constants';
import { CLUB_VOUCHER_DEFAULT_VALID_DAYS } from './club-voucher-orders.types';
import {
  CLUB_VOUCHER_ERROR_CODE,
  clubVoucherError,
} from './club-voucher-orders.errors';

/** 套餐行快照（金额分、时长分钟；与餐饮 packageItems 互斥） */
export interface ClubVoucherSpacePackageLineSnapshot {
  kind: 'goods' | 'service';
  /** 实物商品 ID（服务行为空） */
  productId: number | null;
  /** 商品或服务名称快照 */
  productName: string;
  unit: string | null;
  categoryName: string | null;
  imageUrl: string | null;
  /** 规格签名（规格选项 ID 升序逗号拼接；无规格为空串） */
  specSignature: string;
  /** 每份套餐数量（单份口径，不乘购买份数） */
  quantityPerPack: number;
  /** 基础单价（分；不含规格加价） */
  basePriceFen: number;
  /** 规格加价合计（分） */
  specExtraAmountFen: number;
  /** 单位参考原价（分，含规格加价） */
  unitPriceFen: number;
  /** 单位成本快照（分，仅商品行；缺失为空） */
  unitCostFen: number | null;
  /** 单次服务参考分钟（仅服务行） */
  serviceMinutes: number | null;
  /** 可选关联提成服务 ID / 名称快照 */
  commissionServiceId: number | null;
  commissionServiceName: string | null;
  /** 单份行参考原价（分 = unitPriceFen × quantityPerPack） */
  lineAmountFen: number;
  sortOrder: number;
  /** 冻结规格快照（选项 ID/组名/选项名/加价分/排序） */
  specs: Array<{
    specOptionId: number;
    specGroupNameSnapshot: string | null;
    specOptionNameSnapshot: string;
    extraPriceFen: number;
    sortOrder: number;
  }>;
}

/** 购券时冻结的空间套餐版本快照 */
export interface ClubVoucherSpacePackageSnapshot {
  versionId: number;
  version: number;
  usage: 'space';
  packageName: string;
  rightsDescription: string | null;
  personCount: number | null;
  validDays: number;
  /** 每份套餐参考原价合计（分） */
  originalAmountFen: number;
  spacePolicy: SpacePackagePolicyValue;
  includedMinutes: number | null;
  hourlyRateFen: number | null;
  referenceSpacePriceFen: number;
  usageNotes: string | null;
  applicableSpaceTypes: Array<{
    spaceTypeId: number;
    spaceTypeNameSnapshot: string;
  }>;
  lines: ClubVoucherSpacePackageLineSnapshot[];
}

/** 读取当前空间套餐版本快照（版本号无效 / 非空间用途 / 版本缺失 / 快照缺失均返回 null） */
export const loadCurrentVoucherSpacePackageSnapshot = async (
  prisma: Pick<Prisma.TransactionClient, 'marketingProductPackageVersion'>,
  productId: number,
  packageVersion: number,
): Promise<ClubVoucherSpacePackageSnapshot | null> => {
  if (!Number.isInteger(packageVersion) || packageVersion <= 0) {
    return null;
  }
  const record = await prisma.marketingProductPackageVersion.findFirst({
    where: { productId, version: packageVersion, usage: 'space' },
    select: {
      id: true,
      version: true,
      packageName: true,
      rightsDescription: true,
      personCount: true,
      validDays: true,
      originalAmountFen: true,
      spacePolicy: true,
      spaceIncludedMinutes: true,
      spaceHourlyRateFen: true,
      spaceReferencePriceFen: true,
      spaceUsageNotes: true,
      spaceLines: {
        orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
        select: {
          kind: true,
          productId: true,
          productNameSnapshot: true,
          unitSnapshot: true,
          categoryNameSnapshot: true,
          imageUrlSnapshot: true,
          specSignature: true,
          quantityPerPack: true,
          basePriceFen: true,
          specExtraAmountFen: true,
          unitPriceFen: true,
          unitCostFen: true,
          serviceMinutes: true,
          commissionServiceId: true,
          commissionServiceNameSnapshot: true,
          lineAmountFen: true,
          sortOrder: true,
          specs: {
            orderBy: [{ sortOrder: 'asc' as const }, { id: 'asc' as const }],
            select: {
              specOptionId: true,
              specGroupNameSnapshot: true,
              specOptionNameSnapshot: true,
              extraPriceFen: true,
              sortOrder: true,
            },
          },
        },
      },
      spaceTypes: {
        orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
        select: { spaceTypeId: true, spaceTypeNameSnapshot: true },
      },
    },
  });
  if (!record || !isSpacePackagePolicyValue(record.spacePolicy)) {
    return null;
  }
  if (record.spaceLines.length === 0) {
    return null;
  }
  return {
    versionId: record.id,
    version: record.version,
    usage: 'space',
    packageName: record.packageName,
    rightsDescription: record.rightsDescription,
    personCount: record.personCount,
    validDays: record.validDays ?? CLUB_VOUCHER_DEFAULT_VALID_DAYS,
    originalAmountFen: record.originalAmountFen,
    spacePolicy: record.spacePolicy,
    includedMinutes: record.spaceIncludedMinutes,
    hourlyRateFen: record.spaceHourlyRateFen,
    referenceSpacePriceFen: record.spaceReferencePriceFen ?? 0,
    usageNotes: record.spaceUsageNotes,
    applicableSpaceTypes: record.spaceTypes.map((type) => ({
      spaceTypeId: type.spaceTypeId,
      spaceTypeNameSnapshot: type.spaceTypeNameSnapshot,
    })),
    lines: record.spaceLines.map((line) => ({
      kind: line.kind === 'service' ? 'service' : 'goods',
      productId: line.productId,
      productName: line.productNameSnapshot,
      unit: line.unitSnapshot,
      categoryName: line.categoryNameSnapshot,
      imageUrl: line.imageUrlSnapshot,
      specSignature: line.specSignature ?? '',
      quantityPerPack: line.quantityPerPack,
      basePriceFen: line.basePriceFen ?? line.unitPriceFen,
      specExtraAmountFen: line.specExtraAmountFen ?? 0,
      unitPriceFen: line.unitPriceFen,
      unitCostFen: line.unitCostFen,
      serviceMinutes: line.serviceMinutes,
      commissionServiceId: line.commissionServiceId,
      commissionServiceName: line.commissionServiceNameSnapshot,
      lineAmountFen: line.lineAmountFen,
      sortOrder: line.sortOrder,
      specs: (line.specs ?? []).map((spec) => ({
        specOptionId: spec.specOptionId,
        specGroupNameSnapshot: spec.specGroupNameSnapshot,
        specOptionNameSnapshot: spec.specOptionNameSnapshot,
        extraPriceFen: spec.extraPriceFen,
        sortOrder: spec.sortOrder,
      })),
    })),
  };
};

/**
 * 校验空间套餐购买份数：
 * - 免空间费 / 含 N 分钟每单限购 1 份（避免多份误解为多间房或多段时长）；
 * - 每行展开总量（单份数量 × 购买份数）不得超过约定上限。
 */
export const assertSpacePackagePurchaseQuantity = (
  snapshot: ClubVoucherSpacePackageSnapshot,
  purchaseQuantity: number,
): void => {
  if (!Number.isInteger(purchaseQuantity) || purchaseQuantity < 1) {
    throw new BadRequestException(
      clubVoucherError(
        CLUB_VOUCHER_ERROR_CODE.RULE_PACKAGE_PURCHASE_LIMIT,
        '购买份数必须是大于 0 的整数',
      ),
    );
  }
  if (
    (snapshot.spacePolicy === 'waived' ||
      snapshot.spacePolicy === 'included_minutes') &&
    purchaseQuantity > 1
  ) {
    throw new BadRequestException(
      clubVoucherError(
        CLUB_VOUCHER_ERROR_CODE.RULE_PACKAGE_PURCHASE_LIMIT,
        '该空间套餐每单限购 1 份，整券一次核销',
      ),
    );
  }
  for (const line of snapshot.lines) {
    const totalQuantity = line.quantityPerPack * purchaseQuantity;
    if (
      !Number.isSafeInteger(totalQuantity) ||
      totalQuantity > MARKETING_SPACE_PACKAGE_MAX_TOTAL_QUANTITY
    ) {
      throw new BadRequestException(
        clubVoucherError(
          CLUB_VOUCHER_ERROR_CODE.RULE_PACKAGE_PURCHASE_LIMIT,
          `套餐内「${line.productName}」购买展开总量不能超过 ${MARKETING_SPACE_PACKAGE_MAX_TOTAL_QUANTITY}，请减少购买份数`,
        ),
      );
    }
  }
};

/** 每份套餐冻结参考原价合计：按行单份数量还原 + 冻结的空间参考原价 */
export const resolveFrozenSpacePackageOriginalAmountFen = (
  lines: ReadonlyArray<{
    unitPriceFen: number;
    quantityPerPack: number;
  }>,
  referenceSpacePriceFen: number,
): number =>
  lines.reduce(
    (sum, line) => sum + line.unitPriceFen * line.quantityPerPack,
    referenceSpacePriceFen,
  );

/**
 * 解析订单冻结的整单成本（分）：
 * - 商品明确配置了整份成本（MarketingProduct.costPrice）时优先采用，再乘购买份数；
 * - 否则按实物行单位成本快照 × 每份数量汇总后再乘购买份数；
 * - 实物行缺失成本快照时返回 null（按现有缺省口径，不猜测成本）；
 * - 纯服务行没有实物成本，未配置时按 0 处理。
 */
export const resolveSpacePackageCostFen = (params: {
  snapshot: ClubVoucherSpacePackageSnapshot;
  purchaseQuantity: number;
  explicitPackCostFen: number | null;
}): number | null => {
  const { snapshot, purchaseQuantity, explicitPackCostFen } = params;
  let perPackCostFen: number | null;
  if (explicitPackCostFen !== null) {
    perPackCostFen = explicitPackCostFen;
  } else {
    let goodsCostFen = 0;
    let hasMissingCost = false;
    for (const line of snapshot.lines) {
      if (line.kind !== 'goods') continue;
      if (line.unitCostFen === null) {
        hasMissingCost = true;
        break;
      }
      goodsCostFen += line.unitCostFen * line.quantityPerPack;
    }
    perPackCostFen = hasMissingCost ? null : goodsCostFen;
  }
  if (perPackCostFen === null) {
    return null;
  }
  const totalCostFen = perPackCostFen * purchaseQuantity;
  return Number.isSafeInteger(totalCostFen) ? totalCostFen : null;
};

/** 生成购券冻结空间套餐行（展开总量 = 单份数量 × 购买份数） */
export const buildSpacePackageOrderLineCreates = (
  snapshot: ClubVoucherSpacePackageSnapshot,
  purchaseQuantity: number,
): Prisma.ClubVoucherOrderSpacePackageLineCreateWithoutVoucherOrderInput[] =>
  snapshot.lines.map((line) => {
    const totalQuantity = line.quantityPerPack * purchaseQuantity;
    return {
      kind: line.kind,
      productId: line.productId,
      productNameSnapshot: line.productName,
      unitSnapshot: line.unit,
      categoryNameSnapshot: line.categoryName,
      imageUrlSnapshot: line.imageUrl,
      specSignature: line.specSignature,
      quantityPerPack: line.quantityPerPack,
      purchaseQuantity,
      totalQuantity,
      basePriceFen: line.basePriceFen,
      specExtraAmountFen: line.specExtraAmountFen,
      unitOriginalPriceFen: line.unitPriceFen,
      unitCostFen: line.unitCostFen,
      lineOriginalAmountFen: line.unitPriceFen * totalQuantity,
      serviceMinutes: line.serviceMinutes,
      commissionServiceId: line.commissionServiceId,
      commissionServiceNameSnapshot: line.commissionServiceName,
      sortOrder: line.sortOrder,
      ...(line.specs.length > 0
        ? {
            specs: {
              create: line.specs.map((spec) => ({
                specOptionId: spec.specOptionId,
                specGroupNameSnapshot: spec.specGroupNameSnapshot,
                specOptionNameSnapshot: spec.specOptionNameSnapshot,
                extraPriceFen: spec.extraPriceFen,
                sortOrder: spec.sortOrder,
              })),
            },
          }
        : {}),
    };
  });

/** 生成购券冻结适用空间类型（空集合表示本店全部空间类型可用） */
export const buildSpacePackageOrderTypeCreates = (
  snapshot: ClubVoucherSpacePackageSnapshot,
): Prisma.ClubVoucherOrderSpacePackageSpaceTypeCreateWithoutVoucherOrderInput[] =>
  snapshot.applicableSpaceTypes.map((type, index) => ({
    spaceTypeId: type.spaceTypeId,
    spaceTypeNameSnapshot: type.spaceTypeNameSnapshot,
    sortOrder: index,
  }));

/** 订单行 → 派生的套餐类型（餐饮仍按 scan_ordering；空间套餐按已冻结版本判定） */
export const resolveVoucherOrderPackageKind = (order: {
  usage?: string | null;
  packageVersionId?: number | null;
  packageVersion?: number | null;
}): 'none' | 'space_fixed' | 'catering_fixed' => {
  if (order.usage === 'scan_ordering') {
    return 'catering_fixed';
  }
  if (
    order.usage === 'space' &&
    ((order.packageVersionId ?? 0) > 0 || (order.packageVersion ?? 0) > 0)
  ) {
    return 'space_fixed';
  }
  return 'none';
};
