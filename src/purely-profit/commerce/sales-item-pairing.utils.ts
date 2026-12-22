// 自助下单「已在线支付商品行」与「XX · 自助下单抵扣」行的配对识别。
//
// 背景：空间结账时自助下单商品会落两条 sale_order_items：
// 1) 正向商品行（productName=商品名，salePrice=单价，quantity=数量）；
// 2) 抵扣行（productName=`${商品名} · 自助下单抵扣`，落库金额为正数）。
// 二者在金额口径上必须成对冲减（净额为 0），但「手动加购同款商品」也可能与
// 自助商品同名，不能仅按商品名配对。这里按「同订单 + 同商品名（含规格后缀兼容）
// + 行金额相等」精确配对，供销售记录、利润明细、交班支付汇总共用。
import { SELF_ORDER_DEDUCTION_PRODUCT_NAME } from './commerce.sales-item.utils';

/** 自助下单抵扣行后缀（「 · 自助下单抵扣」） */
export const SELF_ORDER_DEDUCTION_ROW_SUFFIX = ` · ${SELF_ORDER_DEDUCTION_PRODUCT_NAME}`;

/** 配对输入的明细行最小形态（金额为 DB 分，salePrice/profit 兼容 Decimal/number/string） */
export interface SelfOrderPairingRow {
  productName: string;
  salePrice: { toString(): string } | number | string;
  profit?: { toString(): string } | number | string | null;
  quantity: number;
  /** 订单 ID：跨订单的同名同金额行不能互配；调用方单订单场景可省略 */
  orderId?: number | null;
}

export interface SelfOrderPairingResult {
  /** 与抵扣行配对成功的正向商品行下标（金额口径应整体排除，避免与抵扣行重复） */
  pairedPositiveIndexes: Set<number>;
  /** 自助下单抵扣行下标 */
  deductionIndexes: Set<number>;
}

const toAbsCents = (
  value: { toString(): string } | number | string | null | undefined,
): number =>
  value === null || value === undefined ? 0 : Math.abs(Number(value));

const matchesPairedName = (productName: string, baseName: string): boolean =>
  productName === baseName ||
  // 规格行带「（规格）」后缀，抵扣行名称已剥离规格，按前缀兼容
  productName.startsWith(`${baseName}（`);

/** 判断是否为自助下单抵扣行 */
export const isSelfOrderDeductionName = (productName: string): boolean =>
  productName.endsWith(SELF_ORDER_DEDUCTION_ROW_SUFFIX);

/**
 * 配对自助下单正向行与抵扣行。
 *
 * 匹配条件：同订单（双方均带 orderId 时）+ 同商品名（兼容规格后缀）+ 行金额相等；
 * 若存在利润金额也相等的候选，优先精确匹配，避免同名不同价的商品误配。
 */
export const resolveSelfOrderPairing = (
  rows: readonly SelfOrderPairingRow[],
): SelfOrderPairingResult => {
  const pairedPositiveIndexes = new Set<number>();
  const deductionIndexes = new Set<number>();
  const usedPositiveIndexes = new Set<number>();

  rows.forEach((row, index) => {
    if (!isSelfOrderDeductionName(row.productName)) {
      return;
    }
    deductionIndexes.add(index);
    const baseName = row.productName.slice(
      0,
      -SELF_ORDER_DEDUCTION_ROW_SUFFIX.length,
    );
    const deductionAmount = toAbsCents(row.salePrice) * row.quantity;
    const deductionProfit =
      row.profit === undefined || row.profit === null
        ? null
        : toAbsCents(row.profit) * row.quantity;
    let fallbackIndex: number | null = null;
    let matchedIndex: number | null = null;

    for (
      let candidateIndex = 0;
      candidateIndex < rows.length;
      candidateIndex++
    ) {
      const candidate = rows[candidateIndex];
      if (
        candidateIndex === index ||
        usedPositiveIndexes.has(candidateIndex) ||
        pairedPositiveIndexes.has(candidateIndex) ||
        isSelfOrderDeductionName(candidate.productName)
      ) {
        continue;
      }
      if (
        row.orderId != null &&
        candidate.orderId != null &&
        row.orderId !== candidate.orderId
      ) {
        continue;
      }
      if (!matchesPairedName(candidate.productName, baseName)) {
        continue;
      }
      if (
        toAbsCents(candidate.salePrice) * candidate.quantity !==
        deductionAmount
      ) {
        continue;
      }
      if (deductionProfit !== null && candidate.profit !== undefined) {
        if (
          toAbsCents(candidate.profit) * candidate.quantity ===
          deductionProfit
        ) {
          matchedIndex = candidateIndex;
          break;
        }
        if (fallbackIndex === null) {
          fallbackIndex = candidateIndex;
        }
        continue;
      }
      matchedIndex = candidateIndex;
      break;
    }

    const pairIndex = matchedIndex ?? fallbackIndex;
    if (pairIndex !== null && !pairedPositiveIndexes.has(pairIndex)) {
      pairedPositiveIndexes.add(pairIndex);
      usedPositiveIndexes.add(pairIndex);
    }
  });

  return { pairedPositiveIndexes, deductionIndexes };
};
