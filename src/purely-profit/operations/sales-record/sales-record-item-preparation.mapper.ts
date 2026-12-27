// 销售明细准备纯映射：目录查询参数、目录行归一化与 PreparedSalesItem 组装（无数据库 IO）
import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Money } from '../../../shared/money.utils';
import { isAmountDeductionSalesRecordRow } from '../../commerce/commerce.utils';
import type {
  CreateSalesRecordDto,
  SalesRecordItemInputDto,
} from './dto/sales-record.dto';
import { parseNumericProductId } from './sales-record.utils';
import type { CreateSalesRecordOptions } from './sales-record-item-preparation.service';

/**
 * 手动项（非目录商品）的「件数 / 金额」双口径标记。
 *
 * 件数与金额必须分开判定：抵扣行（预付款/续费抵扣/自助下单抵扣）件数与金额都不计；
 * 台位费行、券面消费行「XX（团购券）」件数照计、金额计入（满足 sale_orders.total_quantity 约束）。
 * 销量统计的正确口径在读取侧 buildAmountsPreparedItems，写侧只需满足约束。
 */
function resolvePreparedItemCountFlags(
  salePrice: Money,
  productName: string,
): { countsTowardTotalQuantity: boolean; countsTowardAmounts?: boolean } {
  const countsTowardTotalQuantity = !salePrice.isNegative();
  const countsTowardAmounts =
    !salePrice.isNegative() && !isAmountDeductionSalesRecordRow(productName);
  return countsTowardAmounts === countsTowardTotalQuantity
    ? { countsTowardTotalQuantity }
    : { countsTowardTotalQuantity, countsTowardAmounts };
}

export interface CatalogProductRecord {
  id: number;
  name: string;
  category: string;
  code: string;
  price: number;
  profit: number;
  costPrice: number | null;
  stock: number;
  isActive: boolean;
  image: string | null;
  /** 关联扫码菜单商品上的未接单预留量（普通销售不可占用） */
  reservedQuantity?: number;
}

export interface PreparedSalesItem {
  productId: number | null;
  productName: string;
  categoryName: string;
  salePrice: Money;
  profit: Money;
  quantity: number;
  /** 是否计入销售件数（抵扣行与台位费等虚拟行为 false） */
  countsTowardTotalQuantity: boolean;
  /**
   * 是否计入营业额 / 利润。与件数是两个独立口径：台位费不计件数但必须计入金额。
   * 缺省（undefined）回退 countsTowardTotalQuantity，保持既有调用方行为不变。
   */
  countsTowardAmounts?: boolean;
  image?: string;
  /** P2b fix: 保留系统级虚拟商品 ID（如 'SYS_RENEW_DEDUCTION'），下游按 productId 判定抵扣项 */
  systemProductId?: string;
}

const CATALOG_PRODUCT_SELECT = {
  id: true,
  name: true,
  category: true,
  code: true,
  price: true,
  profit: true,
  costPrice: true,
  stock: true,
  isActive: true,
  image: true,
  scanOrderingMenuProducts: {
    where: { reservedQuantity: { gt: 0 } },
    select: { reservedQuantity: true },
  },
} as const satisfies Prisma.ProductSelect;

export type CatalogProductRow = Prisma.ProductGetPayload<{
  select: typeof CATALOG_PRODUCT_SELECT;
}>;

/** 商品目录查询参数：预读 helper 与 loadProductMap 共用同一查询口径；无数值商品 ID 时返回 null 不查库 */
export function buildCatalogProductsFindManyArgs(
  storeId: number,
  items: Array<{ productId?: string | null }>,
):
  | (Prisma.ProductFindManyArgs & { select: typeof CATALOG_PRODUCT_SELECT })
  | null {
  const numericProductIds = extractNumericProductIds(items);
  if (numericProductIds.length === 0) return null;
  return {
    where: { storeId, deletedAt: null, id: { in: numericProductIds } },
    select: CATALOG_PRODUCT_SELECT,
  };
}

/** 从入参提取去重数值商品 ID（供预读查询与覆盖核对共用） */
export const extractNumericProductIds = (
  items: Array<{ productId?: string | null }>,
): number[] =>
  Array.from(
    new Set(
      items
        .map((item) => parseNumericProductId(item.productId ?? undefined))
        .filter((item): item is number => item !== null),
    ),
  );

export function mapCatalogProductRows(
  products: CatalogProductRow[],
): Map<number, CatalogProductRecord> {
  return new Map(
    products.map((item) => {
      const { scanOrderingMenuProducts, ...product } = item;
      const reservedQuantity = (scanOrderingMenuProducts ?? []).reduce(
        (sum, row) => sum + row.reservedQuantity,
        0,
      );
      return [product.id, { ...product, reservedQuantity }] as const;
    }),
  );
}

type ResolvePriceFn = (
  matchedProduct: CatalogProductRecord | null,
  item: SalesRecordItemInputDto,
) => { salePrice: Money; profit: Money };

/** 由目录快照与入参组装 PreparedSalesItem（纯内存，不访问数据库） */
export function mapPreparedSalesItems(
  dto: CreateSalesRecordDto,
  productMap: Map<number, CatalogProductRecord>,
  resolvePrices: ResolvePriceFn,
  options: CreateSalesRecordOptions,
): PreparedSalesItem[] {
  return dto.items.map((item, index) => {
    const numericProductId = parseNumericProductId(item.productId);
    const matchedProduct =
      numericProductId === null
        ? null
        : (productMap.get(numericProductId) ?? null);
    const quantity = item.quantity;
    if (quantity <= 0) {
      throw new BadRequestException(`第 ${index + 1} 条销售数量必须大于 0`);
    }
    if (matchedProduct) {
      if (!matchedProduct.isActive) {
        throw new BadRequestException(
          `商品【${matchedProduct.name}】已下架，无法销售`,
        );
      }
      // 快速提示读目录快照；权威库存校验在 recordInventoryStockChanges 行锁后重读
      if (
        !options.skipInventoryValidationAndDeduction &&
        matchedProduct.stock - (matchedProduct.reservedQuantity ?? 0) < quantity
      ) {
        throw new BadRequestException(`商品【${matchedProduct.name}】库存不足`);
      }
      const { salePrice, profit } = resolvePrices(matchedProduct, item);
      return {
        productId: matchedProduct.id,
        productName: matchedProduct.name,
        categoryName: matchedProduct.category,
        salePrice,
        profit,
        quantity,
        countsTowardTotalQuantity: true,
        image: matchedProduct.image ?? undefined,
      };
    }
    return buildManualPreparedItem(
      item,
      index,
      numericProductId,
      resolvePrices,
    );
  });
}

function buildManualPreparedItem(
  item: SalesRecordItemInputDto,
  index: number,
  numericProductId: number | null,
  resolvePrices: ResolvePriceFn,
): PreparedSalesItem {
  const productName = item.productName.trim();
  const categoryName = item.categoryName.trim();
  if (productName === '') {
    throw new BadRequestException(`第 ${index + 1} 条商品名称不能为空`);
  }
  if (categoryName === '') {
    throw new BadRequestException(`第 ${index + 1} 条商品分类不能为空`);
  }
  const { salePrice, profit } = resolvePrices(null, item);
  const rawProductId = item.productId?.trim();
  const systemProductId =
    rawProductId && numericProductId === null ? rawProductId : undefined;
  return {
    productId: null,
    productName,
    categoryName,
    salePrice,
    profit,
    quantity: item.quantity,
    // 系统虚拟行不计件数；空间抵扣行以正数存储，必须按商品名判定
    ...resolvePreparedItemCountFlags(salePrice, productName),
    ...(systemProductId ? { systemProductId } : {}),
  };
}
