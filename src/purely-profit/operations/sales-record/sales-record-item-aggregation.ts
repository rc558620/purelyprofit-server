// 销售明细行聚合：按「商品 ID + 商品名称 + 规格」叠加同一订单内的相同商品行
import { Money } from '../../../shared/money.utils';
import {
  isDeductionProductName,
  SELF_ORDER_DEDUCTION_PRODUCT_NAME,
} from '../../commerce/commerce.utils';
import type { SalesReportOrder } from './sales-record-report.query';
import type { SalesRecordAmountsSnapshot } from './sales-record-amounts.domain';

/** 销售明细行：原始商品项 + 与订单 items 原始顺序对齐的规格/原价 */
export interface SalesRecordItemRow {
  item: SalesReportOrder['items'][number];
  specs: string[];
  originalUnitPrice?: number;
}

/**
 * 规格增强（只依赖 specsRows 的最小形状）：
 * - 扫码点餐订单：buildScanOrderingEnrichment 的完整增强（含原价分摊与金额汇总）；
 * - 非扫码订单（空间会话结账）：buildSpaceSessionSpecsEnrichment，仅规格行。
 */
export interface SalesRecordSpecsEnrichment {
  /** 与 order.items 按原始索引一一对应的规格名列表 */
  specsRows: string[][];
  /** 优惠前单价（分转元）；仅扫码增强提供，缺省回退 salePrice */
  originalUnitPrices?: number[];
}

/**
 * 是否为自助下单抵扣行：名字以「 · 自助下单抵扣」结尾。
 * ⚠️ 不能按 productId 识别——`SYS_SELF_ORDER_DEDUCTION` 非数字，
 * 写入 `sale_order_items.product_id`（Int）时实际存的是 null。
 */
export const isSelfOrderDeductionRow = (productName: string): boolean =>
  productName.endsWith(` · ${SELF_ORDER_DEDUCTION_PRODUCT_NAME}`);

/**
 * 列出订单中「可见」的商品行（含在 order.items 中的原始索引）：
 * 仅排除预付/续费抵扣行（这两类抵扣没有对应的正向商品行，是纯粹的负向冲减），
 * 销售记录只展示实际消费。
 *
 * ⚠️ 切勿在此剔除「自助下单抵扣」行及其对应的正向商品行：
 * 二者金额必然等值反号（+N 与 −N），成对出现时净差为 0，正是空间结账
 * `buildSpaceSessionSettlement` 的记账设计——该笔消费已在小程序侧单独生成
 * 销售单（createForPaidOrder），本单不能再计一次营业额。
 * 早期实现只剔除了正向商品行、保留了负向抵扣行，等于把这笔消费减了两遍
 * （本单营业额被多扣 N 元），此处必须成对保留。
 */
export function listVisibleSaleOrderItems(
  order: SalesReportOrder,
): Array<{ item: SalesReportOrder['items'][number]; index: number }> {
  return order.items
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => !isDeductionProductName(item.productName));
}

/**
 * 构建可见销售明细行：
 * 1. 扫码订单的规格/原价快照按订单 items 原始索引对齐（存在抵扣行时索引不漂移）；
 *    非扫码订单（空间会话结账）按行级 specNames 对齐；
 * 2. 过滤抵扣行与自助下单已在线支付的商品行，销售记录只展示实际消费。
 */
export function buildVisibleSalesRecordRows(
  order: SalesReportOrder,
  enrichment?: SalesRecordSpecsEnrichment,
): SalesRecordItemRow[] {
  const rows: SalesRecordItemRow[] = [];
  for (let index = 0; index < order.items.length; index += 1) {
    const item = order.items[index];
    if (isDeductionProductName(item.productName)) continue;
    rows.push({
      item,
      specs: enrichment?.specsRows[index] ?? [],
      originalUnitPrice: enrichment?.originalUnitPrices?.[index],
    });
  }
  return rows;
}

/** 聚合后的销售明细行：数量/小计已叠加，单价为数量加权平均（元） */
export interface AggregatedSalesRecordItem {
  productId: string;
  productName: string;
  categoryName: string;
  salePrice: number;
  profit: number;
  quantity: number;
  subtotal: number;
  specs?: string[];
  originalUnitPrice?: number;
}

/** 聚合分桶：首行 + 累加数量/金额（分） */
interface SalesRecordItemGroup {
  row: SalesRecordItemRow;
  quantity: number;
  subtotal: Money;
  salePriceFenSum: number;
  profitFenSum: number;
  originalUnitPriceFenSum: number;
  hasOriginalUnitPrice: boolean;
}

/** 生成聚合键：商品 ID + 商品名称 + 规格（JSON 序列化避免分隔符歧义） */
function buildSalesRecordItemKey(row: SalesRecordItemRow): string {
  return JSON.stringify([
    row.item.productId ?? 'manual',
    row.item.productName,
    row.specs,
  ]);
}

/** 元金额转分（四舍五入），用于原价加权平均 */
function yuanToFen(yuan: number): number {
  return Math.round(yuan * 100);
}

/**
 * 按「商品 ID + 商品名称 + 规格」合并同一订单内的相同商品行：
 * - 数量 = 各行数量之和；小计 = 各行小计之和（Money 精确累加）
 * - 单价/利润/原价 = 按数量加权平均（分单位计算，避免浮点误差）
 * - 金额合计（totalRevenue/totalProfit/totalQuantity）在聚合前后保持不变
 */
export function aggregateSalesRecordItems(
  rows: SalesRecordItemRow[],
  amounts: SalesRecordAmountsSnapshot['items'],
): AggregatedSalesRecordItem[] {
  const groups = new Map<string, SalesRecordItemGroup>();

  rows.forEach((row, index) => {
    const key = buildSalesRecordItemKey(row);
    const amount = amounts[index];
    const existing = groups.get(key);
    if (existing) {
      existing.quantity += row.item.quantity;
      existing.subtotal = existing.subtotal.add(
        Money.fromInputYuan(amount.subtotal),
      );
      existing.salePriceFenSum +=
        Number(row.item.salePrice) * row.item.quantity;
      existing.profitFenSum += Number(row.item.profit) * row.item.quantity;
      if (row.originalUnitPrice !== undefined) {
        existing.originalUnitPriceFenSum +=
          yuanToFen(row.originalUnitPrice) * row.item.quantity;
      } else {
        existing.hasOriginalUnitPrice = false;
      }
      return;
    }
    groups.set(key, {
      row,
      quantity: row.item.quantity,
      subtotal: Money.fromInputYuan(amount.subtotal),
      salePriceFenSum: Number(row.item.salePrice) * row.item.quantity,
      profitFenSum: Number(row.item.profit) * row.item.quantity,
      originalUnitPriceFenSum:
        row.originalUnitPrice !== undefined
          ? yuanToFen(row.originalUnitPrice) * row.item.quantity
          : 0,
      hasOriginalUnitPrice: row.originalUnitPrice !== undefined,
    });
  });

  return Array.from(groups.values()).map((group) => {
    const { row, quantity } = group;
    return {
      productId:
        row.item.productId !== null
          ? String(row.item.productId)
          : `manual_${row.item.id}`,
      productName: row.item.productName,
      categoryName: row.item.categoryName,
      salePrice: Money.fromDbCents(
        Math.round(group.salePriceFenSum / quantity),
      ).toOutputYuan(),
      profit: Money.fromDbCents(
        Math.round(group.profitFenSum / quantity),
      ).toOutputYuan(),
      quantity,
      subtotal: group.subtotal.toOutputYuan(),
      ...(row.specs.length > 0 ? { specs: row.specs } : {}),
      ...(group.hasOriginalUnitPrice && group.originalUnitPriceFenSum > 0
        ? {
            originalUnitPrice: Money.fromDbCents(
              Math.round(group.originalUnitPriceFenSum / quantity),
            ).toOutputYuan(),
          }
        : {}),
    };
  });
}
