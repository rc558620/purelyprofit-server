// 非餐饮空间套餐购券前可履约性预检（只读检查，不预占实物库存）：
// 商品启停/删除/库存、适用空间类型与当前门店可用空间；开台核销时会再次严格校验并出库。
import { BadRequestException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { resolveAvailableStockMap } from '../../purely-profit/goods/inventory/inventory-stock.query';
import {
  checkGoodsSpecSelection,
  type SpacePackageSpecGroupRecord,
} from '../../purely-profit/marketing/marketing-space-package.validator';
import {
  CLUB_VOUCHER_ERROR_CODE,
  clubVoucherError,
} from './club-voucher-orders.errors';
import type { ClubVoucherSpacePackageSnapshot } from './club-voucher-order-space-package.helper';

/** 可履约性问题类型（C 端只展示首条；商家端可复用完整缺口用于提示） */
export type SpacePackageFeasibilityIssueKind =
  | 'goods_unavailable'
  | 'goods_inactive'
  | 'goods_spec_unavailable'
  | 'goods_stock_shortage'
  | 'space_type_missing'
  | 'space_unavailable';

export interface SpacePackageFeasibilityIssue {
  kind: SpacePackageFeasibilityIssueKind;
  message: string;
  productId?: number;
  requiredQuantity?: number;
  availableStock?: number;
}

/** 空间套餐购券可履约性所需最小读模型 */
export type SpacePackageFeasibilityDb = Pick<
  Prisma.TransactionClient,
  'product' | 'spaceType' | 'space' | 'custodyOrder' | 'scanOrderingMenuProduct'
>;

interface RequiredGoods {
  productId: number;
  productName: string;
  requiredQuantity: number;
}

/** 按实物商品聚合本次购买所需总数量（同商品行合并累加） */
const collectRequiredGoods = (
  snapshot: ClubVoucherSpacePackageSnapshot,
  purchaseQuantity: number,
): RequiredGoods[] => {
  const required = new Map<number, RequiredGoods>();
  for (const line of snapshot.lines) {
    if (line.kind !== 'goods' || line.productId === null) continue;
    const quantity = line.quantityPerPack * purchaseQuantity;
    const existing = required.get(line.productId);
    if (existing) {
      existing.requiredQuantity += quantity;
    } else {
      required.set(line.productId, {
        productId: line.productId,
        productName: line.productName,
        requiredQuantity: quantity,
      });
    }
  }
  return Array.from(required.values());
};

/** 检查当前门店适用空间类型与可用空间（空适用类型表示本店全部空间类型） */
const collectSpaceIssues = async (
  db: SpacePackageFeasibilityDb,
  storeId: number,
  snapshot: ClubVoucherSpacePackageSnapshot,
): Promise<SpacePackageFeasibilityIssue[]> => {
  const issues: SpacePackageFeasibilityIssue[] = [];
  const applicableTypeIds = snapshot.applicableSpaceTypes.map(
    (type) => type.spaceTypeId,
  );
  const [spaceTypes, spaces] = await Promise.all([
    applicableTypeIds.length > 0
      ? db.spaceType.findMany({
          where: { id: { in: applicableTypeIds } },
          select: { id: true, storeId: true },
        })
      : Promise.resolve([] as Array<{ id: number; storeId: number }>),
    db.space.findMany({
      where: { storeId, deletedAt: null },
      select: { id: true, typeId: true },
    }),
  ]);

  if (applicableTypeIds.length > 0) {
    const validTypeIds = new Set(
      spaceTypes
        .filter((type) => type.storeId === storeId)
        .map((type) => type.id),
    );
    const missingType = snapshot.applicableSpaceTypes.find(
      (type) => !validTypeIds.has(type.spaceTypeId),
    );
    if (missingType) {
      issues.push({
        kind: 'space_type_missing',
        message: `套餐适用空间类型「${missingType.spaceTypeNameSnapshot}」已变化，暂不可购买该套餐，请联系门店`,
      });
    }
  }

  const allowedTypeIds =
    applicableTypeIds.length > 0 ? new Set(applicableTypeIds) : null;
  const hasUsableSpace = spaces.some(
    (space) => allowedTypeIds === null || allowedTypeIds.has(space.typeId),
  );
  if (!hasUsableSpace) {
    issues.push({
      kind: 'space_unavailable',
      message: '当前门店暂无可用于该套餐的空间，暂不可购买该套餐，请联系门店',
    });
  }
  return issues;
};

/** 实物商品读侧最小规格结构（仅取购券复检所需字段） */
interface FeasibilityGoodsProductRow {
  id: number;
  storeId: number;
  name: string;
  stock: number;
  isActive: boolean;
  deletedAt: Date | null;
  scanOrderingMenuProducts?: Array<{
    specGroups?: Array<{
      id: number;
      name: string;
      selectionType: string;
      minSelections: number;
      maxSelections: number | null;
      sortOrder: number;
      isActive: boolean;
      options: Array<{
        id: number;
        name: string;
        extraPrice: number;
        isDefault: boolean;
        isActive: boolean;
        sortOrder: number;
      }>;
    }>;
  }>;
}

/** 将商品规格宿主映射为校验入参结构（无规格宿主返回空数组） */
const mapFeasibilitySpecGroups = (
  product: FeasibilityGoodsProductRow,
): SpacePackageSpecGroupRecord[] =>
  (product.scanOrderingMenuProducts?.[0]?.specGroups ?? []).map((group) => ({
    id: group.id,
    name: group.name,
    selectionType: group.selectionType === 'multiple' ? 'multiple' : 'single',
    minSelections: group.minSelections,
    maxSelections: group.maxSelections,
    sortOrder: group.sortOrder,
    isActive: group.isActive,
    options: group.options.map((option) => ({
      id: option.id,
      name: option.name,
      extraPrice: option.extraPrice,
      isDefault: option.isDefault,
      isActive: option.isActive,
      sortOrder: option.sortOrder,
    })),
  }));

/** 复检冻结规格是否仍可售：商品停用/加新必选规格/停用已选规格均需拦截新购券 */
const collectGoodsSpecIssues = (
  product: FeasibilityGoodsProductRow,
  snapshot: ClubVoucherSpacePackageSnapshot,
  displayName: string,
): SpacePackageFeasibilityIssue[] => {
  const goodsLines = snapshot.lines.filter(
    (line) => line.kind === 'goods' && line.productId === product.id,
  );
  if (goodsLines.length === 0) {
    return [];
  }
  const specGroups = mapFeasibilitySpecGroups(product);
  const issues: SpacePackageFeasibilityIssue[] = [];
  for (const line of goodsLines) {
    const checked = checkGoodsSpecSelection(
      { name: product.name, specGroups },
      line.specs.map((spec) => spec.specOptionId),
    );
    if (checked.ok) continue;
    issues.push({
      kind: 'goods_spec_unavailable',
      message: `套餐商品「${displayName}」的规格已变化或停用，暂不可购买该套餐，请联系门店`,
      productId: product.id,
    });
    break;
  }
  return issues;
};

/** 检查实物商品当前可售/可履约、规格有效性与库存缺口（购券时仅预检不预占） */
const collectGoodsIssues = async (
  db: SpacePackageFeasibilityDb,
  storeId: number,
  snapshot: ClubVoucherSpacePackageSnapshot,
  purchaseQuantity: number,
): Promise<SpacePackageFeasibilityIssue[]> => {
  const requiredGoods = collectRequiredGoods(snapshot, purchaseQuantity);
  if (requiredGoods.length === 0) {
    return [];
  }
  const products = await db.product.findMany({
    where: { id: { in: requiredGoods.map((item) => item.productId) } },
    select: {
      id: true,
      storeId: true,
      name: true,
      stock: true,
      isActive: true,
      deletedAt: true,
      scanOrderingMenuProducts: {
        where: { deletedAt: null },
        orderBy: [{ id: 'asc' }],
        take: 1,
        select: {
          specGroups: {
            orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
            select: {
              id: true,
              name: true,
              selectionType: true,
              minSelections: true,
              maxSelections: true,
              sortOrder: true,
              isActive: true,
              options: {
                orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
                select: {
                  id: true,
                  name: true,
                  extraPrice: true,
                  isDefault: true,
                  isActive: true,
                  sortOrder: true,
                },
              },
            },
          },
        },
      },
    },
  });
  const productMap = new Map(products.map((product) => [product.id, product]));
  const availableStockMap = await resolveAvailableStockMap(
    db,
    storeId,
    products,
  );
  const issues: SpacePackageFeasibilityIssue[] = [];
  for (const item of requiredGoods) {
    const product = productMap.get(item.productId);
    const displayName = product?.name ?? item.productName;
    if (!product || product.storeId !== storeId || product.deletedAt !== null) {
      issues.push({
        kind: 'goods_unavailable',
        message: `套餐商品「${displayName}」不存在或已下架，暂不可购买该套餐`,
        productId: item.productId,
        requiredQuantity: item.requiredQuantity,
      });
      continue;
    }
    if (!product.isActive) {
      issues.push({
        kind: 'goods_inactive',
        message: `套餐商品「${displayName}」已停用，暂不可购买该套餐`,
        productId: item.productId,
        requiredQuantity: item.requiredQuantity,
      });
      continue;
    }
    const specIssues = collectGoodsSpecIssues(product, snapshot, displayName);
    issues.push(...specIssues);
    const availableStock =
      availableStockMap.get(item.productId) ?? product.stock;
    if (availableStock < item.requiredQuantity) {
      issues.push({
        kind: 'goods_stock_shortage',
        message: `套餐商品「${displayName}」库存不足，暂不可购买该套餐，请稍后重试或联系门店`,
        productId: item.productId,
        requiredQuantity: item.requiredQuantity,
        availableStock,
      });
    }
  }
  return issues;
};

/** 汇总当前门店是否仍可履一份该空间套餐（只读，不写库存） */
export const collectSpacePackageFeasibilityIssues = async (
  db: SpacePackageFeasibilityDb,
  storeId: number,
  snapshot: ClubVoucherSpacePackageSnapshot,
  purchaseQuantity: number,
): Promise<SpacePackageFeasibilityIssue[]> => {
  const [goodsIssues, spaceIssues] = await Promise.all([
    collectGoodsIssues(db, storeId, snapshot, purchaseQuantity),
    collectSpaceIssues(db, storeId, snapshot),
  ]);
  return [...goodsIssues, ...spaceIssues];
};

/**
 * 购券/报价前的空间套餐可履约性断言：缺货按库存不足错误码抛出，
 * 其余不可履约按套餐不可履约错误码抛出；整笔拦截并给出明确中文原因。
 */
export const assertSpacePackageFeasibleForOrder = async (
  db: SpacePackageFeasibilityDb,
  storeId: number,
  snapshot: ClubVoucherSpacePackageSnapshot,
  purchaseQuantity: number,
): Promise<void> => {
  const issues = await collectSpacePackageFeasibilityIssues(
    db,
    storeId,
    snapshot,
    purchaseQuantity,
  );
  const first = issues[0];
  if (!first) {
    return;
  }
  if (first.kind === 'goods_stock_shortage') {
    throw new BadRequestException(
      clubVoucherError(
        CLUB_VOUCHER_ERROR_CODE.RULE_STOCK_NOT_ENOUGH,
        first.message,
      ),
    );
  }
  throw new BadRequestException(
    clubVoucherError(
      CLUB_VOUCHER_ERROR_CODE.RULE_PACKAGE_NOT_FEASIBLE,
      first.message,
    ),
  );
};
