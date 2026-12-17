// 冻结套餐快照可行性校验：购券/核销时校验当前菜单仍能履约，不改变已冻结快照。
import {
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
