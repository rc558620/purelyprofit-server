// 团购套餐/未履约券对扫码菜单菜品与规格的引用检查（软删/硬删/规格重建保护共用）
import { ClubVoucherOrderStatus, type Prisma } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';

/** 事务内外共用 DB 客户端 */
export type PackageReferenceDbClient = PrismaService | Prisma.TransactionClient;

const UNFULFILLED_VOUCHER_STATUSES: ClubVoucherOrderStatus[] = [
  ClubVoucherOrderStatus.unpaid,
  ClubVoucherOrderStatus.pending,
];

/** 菜单菜品是否被固定套餐模板或未履约餐饮团购券引用 */
export async function isMenuProductReferenced(
  db: PackageReferenceDbClient,
  menuProductId: number,
): Promise<boolean> {
  const [templateCount, voucherCount] = await Promise.all([
    db.marketingProductPackageItem.count({ where: { menuProductId } }),
    db.clubVoucherOrderPackageItem.count({
      where: {
        menuProductId,
        voucherOrder: {
          usage: 'scan_ordering',
          status: { in: UNFULFILLED_VOUCHER_STATUSES },
        },
      },
    }),
  ]);
  return templateCount > 0 || voucherCount > 0;
}

/** 规格选项是否被固定套餐模板或未履约餐饮团购券引用 */
export async function isSpecOptionReferenced(
  db: PackageReferenceDbClient,
  specOptionId: number,
): Promise<boolean> {
  return isAnySpecOptionReferenced(db, [specOptionId]);
}

/** 一组规格选项是否存在套餐模板/未履约券引用 */
export async function isAnySpecOptionReferenced(
  db: PackageReferenceDbClient,
  specOptionIds: ReadonlyArray<number>,
): Promise<boolean> {
  if (specOptionIds.length === 0) return false;
  const ids = [...specOptionIds];
  const [templateCount, voucherCount] = await Promise.all([
    db.marketingProductPackageItemSpec.count({
      where: { specOptionId: { in: ids } },
    }),
    db.clubVoucherOrderPackageItemSpec.count({
      where: {
        specOptionId: { in: ids },
        packageItem: {
          voucherOrder: {
            usage: 'scan_ordering',
            status: { in: UNFULFILLED_VOUCHER_STATUSES },
          },
        },
      },
    }),
  ]);
  return templateCount > 0 || voucherCount > 0;
}

/** 规格组是否（通过其选项）被固定套餐模板或未履约餐饮团购券引用 */
export async function isSpecGroupReferenced(
  db: PackageReferenceDbClient,
  groupId: number,
): Promise<boolean> {
  const options = await db.scanOrderingSpecOption.findMany({
    where: { groupId },
    select: { id: true },
  });
  return isAnySpecOptionReferenced(
    db,
    options.map((option) => option.id),
  );
}
