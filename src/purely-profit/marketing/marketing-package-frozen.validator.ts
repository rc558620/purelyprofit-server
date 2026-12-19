// 冻结套餐快照可行性校验：购券/核销时校验当前菜单仍能履约，不改变已冻结快照。
import {
  assertPackageMenuProductAvailable,
  pickActiveSpecOptions,
  validatePackageItemsAgainstMenu,
  type PackageMenuProductRecord,
} from './marketing-package.validator';

/** 冻结快照行校验入参（单份规格与数量口径） */
export interface FrozenPackageItemCheckInput {
  menuProductId: number;
  specOptionIds: readonly number[];
  quantity: number;
  sortOrder: number;
}

/**
 * 校验冻结套餐明细对当前菜单仍可履约：
 * 菜品/分类未删除未停用、规格仍归属且满足必选/单选/多选规则。
 * 校验失败抛出 BadRequestException，沿用模板校验的可操作文案。
 */
export function validateFrozenPackageItemsAgainstMenu(
  storeId: number,
  menuProducts: ReadonlyArray<PackageMenuProductRecord>,
  items: ReadonlyArray<FrozenPackageItemCheckInput>,
): void {
  validatePackageItemsAgainstMenu(
    storeId,
    menuProducts,
    items.map((item) => ({
      menuProductId: item.menuProductId,
      specOptionIds: Array.from(new Set(item.specOptionIds)).sort(
        (left, right) => left - right,
      ),
      quantity: item.quantity,
      sortOrder: item.sortOrder,
    })),
  );
}

/**
 * 校验已售出券的冻结套餐快照当前仍可履约：
 * 只核对快照引用的菜品/分类仍启用、所选规格仍属于该菜品且组与选项均启用；
 * 不套用当前菜单后来新增/调整的必选、单选、多选规则（旧券按购券时冻结的选择履约）。
 */
export function validateFrozenPackageItemsAvailableAgainstMenu(
  storeId: number,
  menuProducts: ReadonlyArray<PackageMenuProductRecord>,
  items: ReadonlyArray<FrozenPackageItemCheckInput>,
): void {
  const menuMap = new Map(menuProducts.map((product) => [product.id, product]));
  for (const item of items) {
    const product = assertPackageMenuProductAvailable(
      menuMap.get(item.menuProductId),
      storeId,
    );
    pickActiveSpecOptions(product, item.specOptionIds);
  }
}
