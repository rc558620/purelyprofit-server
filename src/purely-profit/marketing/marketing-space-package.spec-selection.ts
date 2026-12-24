// 非餐饮空间套餐商品规格选择校验（纯函数）：保存套餐模板与购券前复检冻结规格共用同一口径
import { BadRequestException } from '@nestjs/common';
import type {
  GoodsSpecSelectionCheck,
  ResolvedGoodsSpec,
  SpacePackageProductRecord,
} from './marketing-space-package.types';

/**
 * 按商品当前规格宿主校验所选规格（纯函数，不抛异常）：
 * 过滤停用组/选项，校验归属与最少/最多/单选规则。
 * 保存套餐模板与购券前复检冻结规格共用同一口径。
 */
export const checkGoodsSpecSelection = (
  product: Pick<SpacePackageProductRecord, 'name' | 'specGroups'>,
  specOptionIds: readonly number[],
): GoodsSpecSelectionCheck => {
  const activeGroups = (product.specGroups ?? []).filter(
    (group) => group.isActive,
  );
  const activeOptionMap = new Map<number, ResolvedGoodsSpec>();
  for (const group of activeGroups) {
    for (const option of group.options) {
      if (option.isActive) {
        activeOptionMap.set(option.id, { option, group });
      }
    }
  }
  const selected: ResolvedGoodsSpec[] = [];
  for (const specOptionId of specOptionIds) {
    const entry = activeOptionMap.get(specOptionId);
    if (!entry) {
      return {
        ok: false,
        message: `套餐商品「${product.name}」的规格已更新或已停用，请重新选择`,
      };
    }
    selected.push(entry);
  }
  for (const group of activeGroups) {
    const selectedCount = selected.filter(
      (entry) => entry.group.id === group.id,
    ).length;
    const minSelections = Math.max(0, group.minSelections ?? 0);
    if (selectedCount < minSelections) {
      return {
        ok: false,
        message: `套餐商品「${product.name}」的规格「${group.name}」至少选择 ${minSelections} 项`,
      };
    }
    if (group.selectionType === 'single' && selectedCount > 1) {
      return {
        ok: false,
        message: `套餐商品「${product.name}」的规格「${group.name}」为单选，最多选择 1 项`,
      };
    }
    if (
      group.maxSelections !== null &&
      group.maxSelections !== undefined &&
      selectedCount > group.maxSelections
    ) {
      return {
        ok: false,
        message: `套餐商品「${product.name}」的规格「${group.name}」最多选择 ${group.maxSelections} 项`,
      };
    }
  }
  return { ok: true, selected };
};

/** 按商品当前规格宿主校验所选规格：不合格直接抛出业务异常 */
export const resolveGoodsSpecs = (
  product: SpacePackageProductRecord,
  specOptionIds: readonly number[],
): ResolvedGoodsSpec[] => {
  const checked = checkGoodsSpecSelection(product, specOptionIds);
  if (!checked.ok) {
    throw new BadRequestException(checked.message);
  }
  return checked.selected;
};
