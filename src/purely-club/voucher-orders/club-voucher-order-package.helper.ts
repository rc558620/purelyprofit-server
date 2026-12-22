// 餐饮固定套餐券：购券时读取当前模板版本、校验当前菜单可履约，并生成订单快照明细（冻结后不依赖现售模板）。
import type { Prisma } from '@prisma/client';
import type { PackageMenuProductRecord } from '../../purely-profit/marketing/marketing-package.validator';
import { validateFrozenPackageItemsAgainstMenu } from '../../purely-profit/marketing/marketing-package-frozen.validator';
import { MARKETING_PACKAGE_DEFAULT_VALID_DAYS } from '../../purely-profit/marketing/marketing-package.constants';

/** 套餐快照规格（单份口径，金额分） */
export interface ClubVoucherPackageSpecSnapshot {
  specOptionId: number;
  groupName: string | null;
  name: string;
  extraPriceFen: number;
  sortOrder: number;
}

/** 套餐快照明细行（每份数量口径，金额分） */
export interface ClubVoucherPackageItemSnapshot {
  menuProductId: number;
  menuProductName: string;
  imageUrl: string | null;
  categoryName: string | null;
  basePriceFen: number;
  specExtraAmountFen: number;
  unitPriceFen: number;
  quantity: number;
  lineAmountFen: number;
  sortOrder: number;
  specs: ClubVoucherPackageSpecSnapshot[];
}

/** 购券时冻结的套餐模板版本快照 */
export interface ClubVoucherPackageSnapshot {
  versionId: number;
  version: number;
  usage: 'scan_ordering';
  packageName: string;
  rightsDescription: string | null;
  personCount: number | null;
  validDays: number;
  originalAmountFen: number;
  items: ClubVoucherPackageItemSnapshot[];
}

/** 读取当前套餐模板版本（不存在/版本号<=0/非餐饮用途返回 null） */
export const loadCurrentVoucherPackageSnapshot = async (
  prisma: Pick<Prisma.TransactionClient, 'marketingProductPackageVersion'>,
  productId: number,
  packageVersion: number,
): Promise<ClubVoucherPackageSnapshot | null> => {
  if (!Number.isInteger(packageVersion) || packageVersion <= 0) {
    return null;
  }
  const record = await prisma.marketingProductPackageVersion.findFirst({
    where: { productId, version: packageVersion, usage: 'scan_ordering' },
    select: {
      id: true,
      version: true,
      packageName: true,
      rightsDescription: true,
      personCount: true,
      validDays: true,
      originalAmountFen: true,
      items: {
        orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
        select: {
          menuProductId: true,
          menuProductNameSnapshot: true,
          imageUrlSnapshot: true,
          categoryNameSnapshot: true,
          quantity: true,
          basePriceFen: true,
          specExtraAmountFen: true,
          unitPriceFen: true,
          lineAmountFen: true,
          sortOrder: true,
          specs: {
            orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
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
    },
  });
  if (!record) {
    return null;
  }
  return {
    versionId: record.id,
    version: record.version,
    usage: 'scan_ordering',
    packageName: record.packageName,
    rightsDescription: record.rightsDescription,
    personCount: record.personCount,
    validDays: record.validDays ?? MARKETING_PACKAGE_DEFAULT_VALID_DAYS,
    originalAmountFen: record.originalAmountFen,
    items: record.items.map((item) => ({
      menuProductId: item.menuProductId,
      menuProductName: item.menuProductNameSnapshot,
      imageUrl: item.imageUrlSnapshot,
      categoryName: item.categoryNameSnapshot,
      basePriceFen: item.basePriceFen,
      specExtraAmountFen: item.specExtraAmountFen,
      unitPriceFen: item.unitPriceFen,
      quantity: item.quantity,
      lineAmountFen: item.lineAmountFen,
      sortOrder: item.sortOrder,
      specs: item.specs.map((spec) => ({
        specOptionId: spec.specOptionId,
        groupName: spec.specGroupNameSnapshot,
        name: spec.specOptionNameSnapshot,
        extraPriceFen: spec.extraPriceFen,
        sortOrder: spec.sortOrder,
      })),
    })),
  };
};

/**
 * 购买前校验当前菜单仍可履约：菜品/分类未停用未删除、规格仍归属且满足必选/单选/多选规则。
 * 不改变模板快照，仅拒绝不可履约的现售套餐。
 */
export const assertVoucherPackageFeasible = async (
  prisma: Pick<Prisma.TransactionClient, 'scanOrderingMenuProduct'>,
  storeId: number,
  snapshot: ClubVoucherPackageSnapshot,
): Promise<void> => {
  const productIds = Array.from(
    new Set(snapshot.items.map((item) => item.menuProductId)),
  );
  const menuProducts = await prisma.scanOrderingMenuProduct.findMany({
    where: { id: { in: productIds }, storeId, deletedAt: null },
    include: {
      category: {
        select: {
          id: true,
          storeId: true,
          name: true,
          isActive: true,
          deletedAt: true,
        },
      },
      specGroups: {
        include: {
          options: true,
        },
      },
    },
  });
  validateFrozenPackageItemsAgainstMenu(
    storeId,
    menuProducts as unknown as PackageMenuProductRecord[],
    snapshot.items.map((item) => ({
      menuProductId: item.menuProductId,
      specOptionIds: item.specs
        .map((spec) => spec.specOptionId)
        .sort((left, right) => left - right),
      quantity: item.quantity,
      sortOrder: item.sortOrder,
    })),
  );
};

/** 按购买份数生成订单冻结明细行（单份数量 × 购买份数 = 展开总量） */
export const buildVoucherPackageOrderItemCreates = (
  snapshot: ClubVoucherPackageSnapshot,
  purchaseQuantity: number,
): Prisma.ClubVoucherOrderPackageItemCreateWithoutVoucherOrderInput[] =>
  snapshot.items.map((item) => {
    const totalQuantity = item.quantity * purchaseQuantity;
    return {
      menuProductId: item.menuProductId,
      menuProductNameSnapshot: item.menuProductName,
      categoryNameSnapshot: item.categoryName,
      imageUrlSnapshot: item.imageUrl,
      quantityPerPack: item.quantity,
      purchaseQuantity,
      totalQuantity,
      basePriceFen: item.basePriceFen,
      specExtraAmountFen: item.specExtraAmountFen,
      unitOriginalPriceFen: item.unitPriceFen,
      lineOriginalAmountFen: item.unitPriceFen * totalQuantity,
      sortOrder: item.sortOrder,
      specs: {
        create: item.specs.map((spec) => ({
          specOptionId: spec.specOptionId,
          specGroupNameSnapshot: spec.groupName,
          specOptionNameSnapshot: spec.name,
          extraPriceFen: spec.extraPriceFen,
          sortOrder: spec.sortOrder,
        })),
      },
    };
  });
