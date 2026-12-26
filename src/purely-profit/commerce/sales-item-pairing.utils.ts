// 自助下单「已在线支付商品行」与「XX · 自助下单抵扣」行的配对识别。
// 空间结账时自助下单商品落两条 sale_order_items：正向商品行（productName=商品名）
// 与抵扣行（productName=`${商品名} · 自助下单抵扣`）。二者必须成对冲减，但「手动加购
// 同款商品」也可能同名，因此按「同订单 + 同商品名（含规格后缀兼容）+ 行金额相等」配对。
// 性能：旧实现按每条抵扣行扫描整个行数组（O(抵扣行数 × 总行数)）；现按「订单桶 →
// 商品名（含规格前缀键）→ 行金额」建索引，再按抵扣行原顺序用单调游标选最小下标候选；
// 无抵扣行走单次线性扫描快速路径，不建立任何索引结构。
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

/** 判断是否为自助下单抵扣行 */
export const isSelfOrderDeductionName = (productName: string): boolean =>
  productName.endsWith(SELF_ORDER_DEDUCTION_ROW_SUFFIX);

/** 同 (订单桶, 商品名键, 行金额) 的候选正向行；数组按原始行下标升序排列 */
interface CandidateGroup {
  indexes: number[];
  /** 与 indexes 平行：undefined 表示原行 profit 字段缺失（精确优先的兜底分支） */
  profits: Array<number | undefined>;
  hasWildcard: boolean;
  allCursor: number;
  wildcardCursor: number;
  definedCursor: number;
  /** 抵扣利润 → 当前扫描游标；仅在有利润匹配查询时按需创建 */
  profitCursors: Map<number, number> | null;
  /** 组内出现过的有限利润值集合；组内候选较多时按需创建 */
  profitKeySet: Set<number> | null;
}

/** 商品名键 → 行金额 → 候选组 */
type NameAmountIndex = Map<string, Map<number, CandidateGroup>>;

const createCandidateGroup = (): CandidateGroup => ({
  indexes: [],
  profits: [],
  hasWildcard: false,
  allCursor: 0,
  wildcardCursor: 0,
  definedCursor: 0,
  profitCursors: null,
  profitKeySet: null,
});

const addCandidateToIndex = (
  index: NameAmountIndex,
  baseNameKey: string,
  amount: number,
  rowIndex: number,
  profitAmount: number | undefined,
): void => {
  let byAmount = index.get(baseNameKey);
  if (!byAmount) {
    byAmount = new Map<number, CandidateGroup>();
    index.set(baseNameKey, byAmount);
  }
  let group = byAmount.get(amount);
  if (!group) {
    group = createCandidateGroup();
    byAmount.set(amount, group);
  }
  group.indexes.push(rowIndex);
  group.profits.push(profitAmount);
  if (profitAmount === undefined) {
    group.hasWildcard = true;
  }
};

/** 取组内最小可用「任意利润」候选（抵扣行 profit 缺失时的原语义） */
const peekAnyCandidate = (
  group: CandidateGroup,
  used: Set<number>,
): number | null => {
  let cursor = group.allCursor;
  const { indexes } = group;
  while (cursor < indexes.length && used.has(indexes[cursor])) {
    cursor += 1;
  }
  group.allCursor = cursor;
  return cursor < indexes.length ? indexes[cursor] : null;
};

/**
 * 取组内最小可用「精确优先」候选：candidate.profit === undefined（wildcard）视为
 * 精确命中；否则要求折算金额与抵扣利润严格相等（NaN 不相等）。
 */
const peekExactCandidate = (
  group: CandidateGroup,
  deductionProfit: number,
  used: Set<number>,
): number | null => {
  let best: number | null = null;
  const { indexes, profits } = group;

  if (group.hasWildcard) {
    let cursor = group.wildcardCursor;
    while (cursor < indexes.length) {
      const candidateIndex = indexes[cursor];
      if (used.has(candidateIndex)) {
        cursor += 1;
        continue;
      }
      if (profits[cursor] === undefined) {
        best = candidateIndex;
        break;
      }
      cursor += 1;
    }
    group.wildcardCursor = cursor;
  }

  if (
    Number.isNaN(deductionProfit) ||
    !groupHasProfit(group, deductionProfit)
  ) {
    return best;
  }

  if (!group.profitCursors) {
    group.profitCursors = new Map<number, number>();
  }
  let cursor = group.profitCursors.get(deductionProfit) ?? 0;
  while (cursor < indexes.length) {
    const candidateIndex = indexes[cursor];
    if (used.has(candidateIndex)) {
      cursor += 1;
      continue;
    }
    if (profits[cursor] === deductionProfit) {
      if (best === null || candidateIndex < best) {
        best = candidateIndex;
      }
      break;
    }
    cursor += 1;
  }
  group.profitCursors.set(deductionProfit, cursor);
  return best;
};

const groupHasProfit = (
  group: CandidateGroup,
  deductionProfit: number,
): boolean => {
  if (group.indexes.length <= 6) {
    return group.profits.some((value) => value === deductionProfit);
  }
  if (!group.profitKeySet) {
    const profitKeySet = new Set<number>();
    for (const value of group.profits) {
      if (value !== undefined && !Number.isNaN(value)) {
        profitKeySet.add(value);
      }
    }
    group.profitKeySet = profitKeySet;
  }
  return group.profitKeySet.has(deductionProfit);
};

/** 取组内最小可用利润兜底候选；调用时全局精确优先候选均已不可用 */
const peekFallbackCandidate = (
  group: CandidateGroup,
  used: Set<number>,
): number | null => {
  let cursor = group.definedCursor;
  const { indexes, profits } = group;
  while (cursor < indexes.length) {
    const candidateIndex = indexes[cursor];
    if (used.has(candidateIndex) || profits[cursor] === undefined) {
      cursor += 1;
      continue;
    }
    group.definedCursor = cursor;
    return candidateIndex;
  }
  group.definedCursor = cursor;
  return null;
};

const pickMin = (
  current: number | null,
  candidate: number | null,
): number | null => {
  if (candidate === null) return current;
  if (current === null || candidate < current) return candidate;
  return current;
};

const lookupGroup = (
  index: NameAmountIndex,
  baseName: string,
  amount: number,
): CandidateGroup | undefined => index.get(baseName)?.get(amount);

/**
 * 配对自助下单正向行与抵扣行（同订单 + 同商品名兼容规格后缀 + 行金额相等；
 * 利润金额相等优先精确匹配，否则首个候选兜底）。结果与逐条扫描旧实现严格等价。
 * @param getOrderId 可选订单 ID 读取器；行对象已带 orderId 字段时可省略
 */
export const resolveSelfOrderPairing = <T extends SelfOrderPairingRow>(
  rows: readonly T[],
  getOrderId?: (row: T) => number | null | undefined,
): SelfOrderPairingResult => {
  const deductionIndexes = new Set<number>();
  const deductions: Array<{
    index: number;
    baseName: string;
    amount: number;
    profit: number | null;
    orderId: number | null;
  }> = [];
  // 只有被某条抵扣行引用的「基础商品名 + 行金额」才可能参与配对，
  // 候选行注册前先按此过滤，避免为大周期里大量无关行建立索引对象。
  const requiredAmountsByBase = new Map<string, Set<number>>();
  let hasNullOrderDeduction = false;
  let hasNonNullOrderCandidate = false;

  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    const rawOrderId = getOrderId ? getOrderId(row) : row.orderId;
    const orderId =
      rawOrderId === undefined || rawOrderId === null ? null : rawOrderId;
    if (isSelfOrderDeductionName(row.productName)) {
      deductionIndexes.add(index);
      const baseName = row.productName.slice(
        0,
        -SELF_ORDER_DEDUCTION_ROW_SUFFIX.length,
      );
      const amount = toAbsCents(row.salePrice) * row.quantity;
      const profit =
        row.profit === undefined || row.profit === null
          ? null
          : toAbsCents(row.profit) * row.quantity;
      deductions.push({ index, baseName, amount, profit, orderId });
      if (orderId === null) {
        hasNullOrderDeduction = true;
      }
      if (!Number.isNaN(amount)) {
        let requiredAmounts = requiredAmountsByBase.get(baseName);
        if (!requiredAmounts) {
          requiredAmounts = new Set<number>();
          requiredAmountsByBase.set(baseName, requiredAmounts);
        }
        requiredAmounts.add(amount);
      }
      continue;
    }
    if (orderId !== null) {
      hasNonNullOrderCandidate = true;
    }
  }

  const pairedPositiveIndexes = new Set<number>();
  if (deductions.length === 0) {
    return { pairedPositiveIndexes, deductionIndexes };
  }

  const nullOrderBucket: NameAmountIndex = new Map();
  const orderBuckets = new Map<number, NameAmountIndex>();
  // 抵扣行无 orderId 时可匹配任意订单候选，需要覆盖全量候选的索引；
  // 当所有候选本身都无 orderId 时，nullOrderBucket 已覆盖全量，无需重复建立。
  const globalIndex: NameAmountIndex | null =
    hasNullOrderDeduction && hasNonNullOrderCandidate ? new Map() : null;

  const matchedNameKeys: string[] = [];
  for (let index = 0; index < rows.length; index += 1) {
    if (deductionIndexes.has(index)) {
      continue;
    }
    const row = rows[index];
    const amount = toAbsCents(row.salePrice) * row.quantity;
    if (Number.isNaN(amount)) {
      // 旧实现里 NaN 行金额永不等于任何抵扣金额，直接不进入索引
      continue;
    }
    const name = row.productName;
    matchedNameKeys.length = 0;
    if (requiredAmountsByBase.get(name)?.has(amount)) {
      matchedNameKeys.push(name);
    }
    let parenIndex = name.indexOf('（');
    while (parenIndex !== -1) {
      const prefixKey = name.slice(0, parenIndex);
      if (requiredAmountsByBase.get(prefixKey)?.has(amount)) {
        matchedNameKeys.push(prefixKey);
      }
      parenIndex = name.indexOf('（', parenIndex + 1);
    }
    if (matchedNameKeys.length === 0) {
      continue;
    }

    const profitAmount =
      row.profit === undefined
        ? undefined
        : toAbsCents(row.profit) * row.quantity;
    const rawOrderId = getOrderId ? getOrderId(row) : row.orderId;
    const orderId =
      rawOrderId === undefined || rawOrderId === null ? null : rawOrderId;
    let bucket: NameAmountIndex | null = null;
    if (orderId === null) {
      bucket = nullOrderBucket;
    } else {
      let existing = orderBuckets.get(orderId);
      if (!existing) {
        existing = new Map();
        orderBuckets.set(orderId, existing);
      }
      bucket = existing;
    }

    for (const nameKey of matchedNameKeys) {
      addCandidateToIndex(bucket, nameKey, amount, index, profitAmount);
      if (globalIndex) {
        addCandidateToIndex(globalIndex, nameKey, amount, index, profitAmount);
      }
    }
  }

  for (const deduction of deductions) {
    if (Number.isNaN(deduction.amount)) {
      continue;
    }
    const groups: CandidateGroup[] = [];
    const addGroup = (index: NameAmountIndex | undefined): void => {
      if (!index) return;
      const group = lookupGroup(index, deduction.baseName, deduction.amount);
      if (group) groups.push(group);
    };
    if (deduction.orderId === null) {
      addGroup(globalIndex ?? nullOrderBucket);
    } else {
      addGroup(orderBuckets.get(deduction.orderId));
      addGroup(nullOrderBucket);
    }
    if (groups.length === 0) {
      continue;
    }

    let bestIndex: number | null = null;
    if (deduction.profit === null) {
      for (const group of groups) {
        bestIndex = pickMin(
          bestIndex,
          peekAnyCandidate(group, pairedPositiveIndexes),
        );
      }
    } else {
      for (const group of groups) {
        bestIndex = pickMin(
          bestIndex,
          peekExactCandidate(group, deduction.profit, pairedPositiveIndexes),
        );
      }
      if (bestIndex === null) {
        for (const group of groups) {
          bestIndex = pickMin(
            bestIndex,
            peekFallbackCandidate(group, pairedPositiveIndexes),
          );
        }
      }
    }

    if (bestIndex !== null) {
      pairedPositiveIndexes.add(bestIndex);
    }
  }

  return { pairedPositiveIndexes, deductionIndexes };
};
