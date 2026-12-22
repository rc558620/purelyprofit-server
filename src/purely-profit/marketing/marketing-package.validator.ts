// 固定套餐校验/规范化纯函数（无数据库副作用）：同菜同规格合并、菜单启用与规格归属、计算快照金额
import { BadRequestException } from '@nestjs/common';
import { Money } from '../../shared/money.utils';
import {
  MARKETING_PACKAGE_DEFAULT_VALID_DAYS,
  MARKETING_PACKAGE_MAX_ITEMS,
  MARKETING_PACKAGE_MAX_PURCHASE_QUANTITY,
  MARKETING_PACKAGE_MAX_QUANTITY,
  MARKETING_PACKAGE_MAX_SPEC_OPTIONS,
} from './marketing-package.constants';
import type { MarketingProductPackageItemInputDto } from './dto/marketing-product-package.dto';

/** 菜单商品读侧最小结构（含分类与规格组/选项，便于纯函数校验） */
export interface PackageMenuProductRecord {
  id: number;
  storeId: number;
  name: string;
  imageUrl: string | null;
  basePrice: number;
  isActive: boolean;
  deletedAt: Date | null;
  category: {
    id: number;
    storeId: number;
    name: string;
    isActive: boolean;
    deletedAt: Date | null;
  };
  specGroups: PackageMenuSpecGroupRecord[];
}

export interface PackageMenuSpecGroupRecord {
  id: number;
  name: string;
  selectionType: 'single' | 'multiple';
  minSelections: number;
  maxSelections: number | null;
  isActive: boolean;
  sortOrder: number;
  options: PackageMenuSpecOptionRecord[];
}

export interface PackageMenuSpecOptionRecord {
  id: number;
  name: string;
  extraPrice: number;
  isActive: boolean;
  sortOrder: number;
}

/** 规范化后的套餐行入参（同菜同规格已合并、规格 ID 升序去重） */
export interface NormalizedPackageItemInput {
  menuProductId: number;
  specOptionIds: number[];
  quantity: number;
  sortOrder: number;
}

/** 可写入模板版本的套餐明细快照（金额单位：分） */
export interface NormalizedPackageItemSnapshot {
  menuProductId: number;
  menuProductNameSnapshot: string;
  imageUrlSnapshot: string | null;
  categoryNameSnapshot: string | null;
  specSignature: string;
  quantity: number;
  basePriceFen: number;
  specExtraAmountFen: number;
  unitPriceFen: number;
  lineAmountFen: number;
  sortOrder: number;
  specs: NormalizedPackageItemSpecSnapshot[];
}

export interface NormalizedPackageItemSpecSnapshot {
  specOptionId: number;
  specGroupNameSnapshot: string | null;
  specOptionNameSnapshot: string;
  extraPriceFen: number;
  sortOrder: number;
}

/** 规格签名：升序规格 ID 逗号拼接；空规格为空串 */
export const buildSpecSignature = (specOptionIds: number[]): string =>
  specOptionIds.join(',');

/**
 * 规范化套餐行入参：
 * - 数量 1..999、规格选项最多 20 个并升序去重；
 * - 同菜品 + 同规格组合合并为一行（数量累加，超过上限拒绝）；
 * - 不同规格分行；按 sortOrder 与提交顺序稳定排序。
 */
export function normalizePackageItemInputs(
  rawItems: ReadonlyArray<MarketingProductPackageItemInputDto> | undefined,
): NormalizedPackageItemInput[] {
  const items = rawItems ?? [];
  if (items.length > MARKETING_PACKAGE_MAX_ITEMS) {
    throw new BadRequestException(
      `套餐明细最多 ${MARKETING_PACKAGE_MAX_ITEMS} 行`,
    );
  }
  const merged = new Map<
    string,
    NormalizedPackageItemInput & { firstIndex: number }
  >();
  items.forEach((item, index) => {
    const quantity = Number(item.quantity);
    if (
      !Number.isInteger(quantity) ||
      quantity < 1 ||
      quantity > MARKETING_PACKAGE_MAX_QUANTITY
    ) {
      throw new BadRequestException(
        `套餐菜品数量必须在 1 到 ${MARKETING_PACKAGE_MAX_QUANTITY} 之间`,
      );
    }
    const specOptionIds = normalizeSpecOptionIds(item.specOptionIds);
    const menuProductId = Number(item.menuProductId);
    if (!Number.isInteger(menuProductId) || menuProductId < 1) {
      throw new BadRequestException('套餐菜品 ID 不合法');
    }
    const sortOrder = item.sortOrder ?? index;
    if (!Number.isInteger(sortOrder) || sortOrder < 0) {
      throw new BadRequestException('套餐明细排序值不合法');
    }
    const key = `${menuProductId}:${buildSpecSignature(specOptionIds)}`;
    const existing = merged.get(key);
    if (existing) {
      const nextQuantity = existing.quantity + quantity;
      if (nextQuantity > MARKETING_PACKAGE_MAX_QUANTITY) {
        throw new BadRequestException(
          `同菜品同规格合并后每份数量不能超过 ${MARKETING_PACKAGE_MAX_QUANTITY}`,
        );
      }
      existing.quantity = nextQuantity;
      existing.sortOrder = Math.min(existing.sortOrder, sortOrder);
      return;
    }
    merged.set(key, {
      menuProductId,
      specOptionIds,
      quantity,
      sortOrder,
      firstIndex: index,
    });
  });
  return Array.from(merged.values())
    .sort(
      (left, right) =>
        left.sortOrder - right.sortOrder || left.firstIndex - right.firstIndex,
    )
    .map(({ firstIndex: _firstIndex, ...item }) => item);
}

function normalizeSpecOptionIds(
  rawIds: ReadonlyArray<number> | undefined,
): number[] {
  const ids = rawIds ?? [];
  if (ids.length > MARKETING_PACKAGE_MAX_SPEC_OPTIONS) {
    throw new BadRequestException(
      `单行套餐规格选项最多 ${MARKETING_PACKAGE_MAX_SPEC_OPTIONS} 个`,
    );
  }
  const normalized = ids.map((id) => Number(id));
  for (const id of normalized) {
    if (!Number.isInteger(id) || id < 1) {
      throw new BadRequestException('套餐规格选项 ID 不合法');
    }
  }
  return Array.from(new Set(normalized)).sort((left, right) => left - right);
}

type ResolvedSpecOption = {
  option: PackageMenuSpecOptionRecord;
  group: PackageMenuSpecGroupRecord;
};

/** 校验菜品/分类存在、归属当前门店、未删除未停用，返回可用的菜品记录 */
export function assertPackageMenuProductAvailable(
  product: PackageMenuProductRecord | undefined,
  storeId: number,
): PackageMenuProductRecord {
  if (
    !product ||
    product.storeId !== storeId ||
    product.deletedAt !== null ||
    product.category.storeId !== storeId ||
    product.category.deletedAt !== null
  ) {
    throw new BadRequestException(
      '套餐明细包含不存在、已删除或不属于当前门店的菜品，请刷新后重试',
    );
  }
  if (!product.category.isActive) {
    throw new BadRequestException(
      `菜品【${product.name}】所属分类已停用，暂不可选择`,
    );
  }
  if (!product.isActive) {
    throw new BadRequestException(
      `菜品【${product.name}】已下架，请刷新菜单后重试`,
    );
  }
  return product;
}

/** 校验所选规格仍属于菜品且规格组/选项均启用，返回对应规格与规格组 */
export function pickActiveSpecOptions(
  product: PackageMenuProductRecord,
  specOptionIds: readonly number[],
): ResolvedSpecOption[] {
  const activeOptions = buildActiveOptionMap(product);
  return specOptionIds.map((specOptionId) => {
    const entry = activeOptions.get(specOptionId);
    if (!entry) {
      throw new BadRequestException(
        `菜品【${product.name}】的规格已更新或已停用，请重新选择`,
      );
    }
    return entry;
  });
}

/** 校验套餐行对应的菜单菜品/分类/规格，并生成不可变快照（金额：分） */
export function validatePackageItemsAgainstMenu(
  storeId: number,
  menuProducts: ReadonlyArray<PackageMenuProductRecord>,
  inputs: ReadonlyArray<NormalizedPackageItemInput>,
): NormalizedPackageItemSnapshot[] {
  const menuMap = new Map(menuProducts.map((product) => [product.id, product]));
  return inputs.map((input) => {
    const product = assertPackageMenuProductAvailable(
      menuMap.get(input.menuProductId),
      storeId,
    );
    return buildPackageItemSnapshot(product, input);
  });
}

function buildPackageItemSnapshot(
  product: PackageMenuProductRecord,
  input: NormalizedPackageItemInput,
): NormalizedPackageItemSnapshot {
  const selected = pickActiveSpecOptions(product, input.specOptionIds);
  assertSpecSelectionRules(product, selected);
  return assemblePackageItemSnapshot(product, input, selected);
}

function buildActiveOptionMap(
  product: PackageMenuProductRecord,
): Map<number, ResolvedSpecOption> {
  const map = new Map<number, ResolvedSpecOption>();
  for (const group of product.specGroups) {
    if (!group.isActive) continue;
    for (const option of group.options) {
      if (option.isActive) map.set(option.id, { option, group });
    }
  }
  return map;
}

function assertSpecSelectionRules(
  product: PackageMenuProductRecord,
  selected: ReadonlyArray<ResolvedSpecOption>,
): void {
  for (const group of product.specGroups) {
    if (!group.isActive) continue;
    const selectedCount = selected.filter(
      (entry) => entry.group.id === group.id,
    ).length;
    const minSelections = Math.max(0, group.minSelections ?? 0);
    if (selectedCount < minSelections) {
      throw new BadRequestException(
        `菜品【${product.name}】的规格「${group.name}」至少选择 ${minSelections} 项`,
      );
    }
    if (group.selectionType === 'single' && selectedCount > 1) {
      throw new BadRequestException(
        `菜品【${product.name}】的规格「${group.name}」为单选，最多选择 1 项`,
      );
    }
    if (
      group.maxSelections !== null &&
      group.maxSelections !== undefined &&
      selectedCount > group.maxSelections
    ) {
      throw new BadRequestException(
        `菜品【${product.name}】的规格「${group.name}」最多选择 ${group.maxSelections} 项`,
      );
    }
  }
}

function assemblePackageItemSnapshot(
  product: PackageMenuProductRecord,
  input: NormalizedPackageItemInput,
  selected: ReadonlyArray<ResolvedSpecOption>,
): NormalizedPackageItemSnapshot {
  const specExtraAmount = selected.reduce(
    (sum, entry) => sum.add(Money.fromDbCents(entry.option.extraPrice)),
    Money.zero(),
  );
  const unitPrice = Money.fromDbCents(product.basePrice).add(specExtraAmount);
  if (unitPrice.toDbCents() < 0) {
    throw new BadRequestException(
      `菜品【${product.name}】规格组合后单价不能为负数`,
    );
  }
  const lineAmount = unitPrice.multiply(input.quantity);
  return {
    menuProductId: product.id,
    menuProductNameSnapshot: product.name,
    imageUrlSnapshot: product.imageUrl ?? null,
    categoryNameSnapshot: product.category.name,
    specSignature: buildSpecSignature(input.specOptionIds),
    quantity: input.quantity,
    basePriceFen: product.basePrice,
    specExtraAmountFen: specExtraAmount.toDbCents(),
    unitPriceFen: unitPrice.toDbCents(),
    lineAmountFen: lineAmount.toDbCents(),
    sortOrder: input.sortOrder,
    specs: selected.map((entry, index) => ({
      specOptionId: entry.option.id,
      specGroupNameSnapshot: entry.group.name,
      specOptionNameSnapshot: entry.option.name,
      extraPriceFen: entry.option.extraPrice,
      sortOrder: index,
    })),
  };
}

/**
 * 购买前校验：按购买份数展开后仍满足录入订单的单笔行数（50）与单行数量（999）上限。
 * 返回展开后的每个菜品行总量校验结果，供团购券下单步骤复用。
 */
export function assertExpandedPackageWithinManualEntryLimits(
  items: ReadonlyArray<{ quantity: number }>,
  purchaseQuantity: number,
): void {
  if (
    !Number.isInteger(purchaseQuantity) ||
    purchaseQuantity < 1 ||
    purchaseQuantity > MARKETING_PACKAGE_MAX_PURCHASE_QUANTITY
  ) {
    throw new BadRequestException(
      `购买份数必须在 1 到 ${MARKETING_PACKAGE_MAX_PURCHASE_QUANTITY} 之间`,
    );
  }
  if (items.length > MARKETING_PACKAGE_MAX_ITEMS) {
    throw new BadRequestException(
      `套餐展开后超过单笔订单 ${MARKETING_PACKAGE_MAX_ITEMS} 行上限`,
    );
  }
  for (const item of items) {
    if (item.quantity * purchaseQuantity > MARKETING_PACKAGE_MAX_QUANTITY) {
      throw new BadRequestException(
        `购买 ${purchaseQuantity} 份后单个菜品数量超过 ${MARKETING_PACKAGE_MAX_QUANTITY} 上限`,
      );
    }
  }
}

/** 餐饮团购券服务端字段限制：非餐饮计费字段不得由隐藏控件偷偷写入 */
export function assertCateringProductFields(dto: {
  type?: string;
  billingMode?: string;
  hourlyRate?: number | null;
  countdownMinutes?: number | null;
  countdownPrice?: number | null;
  autoCheckout?: boolean;
  durationMinutes?: number | null;
}): void {
  if (dto.type !== undefined && dto.type !== 'voucher') {
    throw new BadRequestException('餐饮门店仅支持餐饮团购券商品');
  }
  if (dto.billingMode !== undefined && dto.billingMode !== 'items') {
    throw new BadRequestException('餐饮团购券不支持开台计费方式');
  }
  if (dto.hourlyRate !== undefined && dto.hourlyRate !== null) {
    throw new BadRequestException('餐饮团购券不支持计时单价');
  }
  if (dto.countdownMinutes !== undefined && dto.countdownMinutes !== null) {
    throw new BadRequestException('餐饮团购券不支持倒计时预设时长');
  }
  if (dto.countdownPrice !== undefined && dto.countdownPrice !== null) {
    throw new BadRequestException('餐饮团购券不支持台位费');
  }
  if (dto.autoCheckout === true) {
    throw new BadRequestException('餐饮团购券不支持到时自动结账');
  }
  if (dto.durationMinutes !== undefined && dto.durationMinutes !== null) {
    throw new BadRequestException('餐饮团购券不支持服务时长');
  }
}

/** 有效天数（快照口径）：商品未配置时按默认 7 天固化 */
export const resolveEffectiveValidDays = (
  validDays: number | null | undefined,
): number => validDays ?? MARKETING_PACKAGE_DEFAULT_VALID_DAYS;
