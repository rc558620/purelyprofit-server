import type { CostCategory } from '@prisma/client';
import {
  isGrouponVoucherItemName,
  isSpacePackageConsumptionItemName,
  SPACE_FEE_NAME_RE,
  toOptionalMediaText,
} from '../../commerce/commerce.utils';
import { getShanghaiDayStartMs } from '../../../shared/shanghai-time.utils';
import { Money, type MoneyDbCentsInput } from '../../../shared/money.utils';
import {
  isEligibleSaleRow,
  isInRange,
  resolveProfitProductName,
  resolveSelfOrderExcludedIndexes,
} from './profit-detail.domain';
import type {
  AggregatedRankProduct,
  CostAggregationResult,
  CostRecordRow,
  ProfitDateRange,
  SaleOrderItemRow,
  SalesAggregationResult,
} from './profit-detail.types';

/** 流式游标：与销售行（order.date, id）、成本行（date, id）排序键一致 */
export interface ProfitStreamCursor {
  date: Date;
  id: number;
}

/** 销售流式聚合开关：与原 buildProfitSnapshot 的 `{ daily: withDailyDetails }` 对齐（排行始终收集） */
export interface SalesStreamOptions {
  daily: boolean;
}

export interface CostStreamOptions {
  daily: boolean;
  category: boolean;
}

type SalePageFetcher = (
  cursor: ProfitStreamCursor | null,
) => Promise<SaleOrderItemRow[]>;

type CostPageFetcher = (
  cursor: ProfitStreamCursor | null,
) => Promise<CostRecordRow[]>;

interface StreamRankProduct {
  id: string;
  name: string;
  category: string;
  price: Money;
  profitPerUnit: Money;
  quantity: number;
  totalProfitCents: number;
  totalRevenueCents: number;
  image?: string;
}

/** 整数分快路径；非安全整数时回退 Money 校验（保持与原 fromDbCents 一致的抛错语义） */
const toCents = (value: MoneyDbCentsInput): number =>
  typeof value === 'number' && Number.isSafeInteger(value)
    ? value
    : Money.fromDbCents(value).toDbCents();

/** 与 Money.multiply 的安全整数 × 安全整数快路径完全一致，溢出或非整数回退 Decimal */
const multiplyCents = (unitCents: number, quantity: number): number => {
  const product = unitCents * quantity;
  return Number.isSafeInteger(quantity) && Number.isSafeInteger(product)
    ? product
    : Money.fromDbCents(unitCents).multiply(quantity).toDbCents();
};

const toMoneyMap = <K>(source: Map<K, number>): Map<K, Money> => {
  const result = new Map<K, Money>();
  for (const [key, cents] of source) {
    result.set(key, Money.fromDbCents(cents));
  }
  return result;
};

/** 券面 / 空间套餐父行 / 空间费用行只不进商品排行，金额汇总仍计入（与 domain 口径一致） */
const isExcludedFromRank = (row: SaleOrderItemRow): boolean =>
  isGrouponVoucherItemName(row.productName, row.categoryName ?? undefined) ||
  isSpacePackageConsumptionItemName(
    row.productName,
    row.categoryName ?? undefined,
  ) ||
  SPACE_FEE_NAME_RE.test(row.productName);

/**
 * 裸整数分销售累加器：内部不持有全量行数组，只在结束时一次性把分包装为 Money。
 * 商品首行价格/利润快照仅在商品首次入榜时构造一次 Money，后续只累加裸整数分。
 */
export class SalesStreamAccumulator {
  private revenueCents = 0;
  private totalProfitCents = 0;
  private goodsCostCents = 0;
  private orderCount = 0;
  private readonly dailyRevenueMap = new Map<number, number>();
  private readonly dailyProfitMap = new Map<number, number>();
  private readonly dailyGoodsCostMap = new Map<number, number>();
  private readonly rankMap = new Map<string, StreamRankProduct>();

  constructor(private readonly options: SalesStreamOptions) {}

  accumulateRow(row: SaleOrderItemRow, timestamp: number): void {
    const itemRevenueCents = multiplyCents(
      toCents(row.salePrice),
      row.quantity,
    );
    const itemProfitCents = multiplyCents(toCents(row.profit), row.quantity);
    const itemGoodsCostCents = itemRevenueCents - itemProfitCents;

    this.revenueCents += itemRevenueCents;
    this.totalProfitCents += itemProfitCents;
    this.goodsCostCents += itemGoodsCostCents;

    if (this.options.daily) {
      const dayStart = getShanghaiDayStartMs(timestamp);
      this.addDailyCents(dayStart, itemRevenueCents, itemProfitCents);
    }

    if (!isExcludedFromRank(row)) {
      this.mergeRankProduct(row, itemRevenueCents, itemProfitCents);
    }
  }

  /** 累加一个已闭合 dateMs 窗口内去重后的有效订单数（跨窗口 order.id 天然不相交） */
  addOrderCount(windowOrderCount: number): void {
    this.orderCount += windowOrderCount;
  }

  toResult(): SalesAggregationResult {
    return {
      revenue: Money.fromDbCents(this.revenueCents),
      totalProfit: Money.fromDbCents(this.totalProfitCents),
      goodsCost: Money.fromDbCents(this.goodsCostCents),
      orderCount: this.orderCount,
      dailyRevenueMap: this.options.daily
        ? toMoneyMap(this.dailyRevenueMap)
        : new Map<number, Money>(),
      dailyProfitMap: this.options.daily
        ? toMoneyMap(this.dailyProfitMap)
        : new Map<number, Money>(),
      dailyGoodsCostMap: this.options.daily
        ? toMoneyMap(this.dailyGoodsCostMap)
        : new Map<number, Money>(),
      rankMap: this.buildRankMap(),
    };
  }

  private addDailyCents(
    dayStart: number,
    revenueCents: number,
    profitCents: number,
  ): void {
    this.dailyRevenueMap.set(
      dayStart,
      (this.dailyRevenueMap.get(dayStart) ?? 0) + revenueCents,
    );
    this.dailyProfitMap.set(
      dayStart,
      (this.dailyProfitMap.get(dayStart) ?? 0) + profitCents,
    );
    this.dailyGoodsCostMap.set(
      dayStart,
      (this.dailyGoodsCostMap.get(dayStart) ?? 0) +
        (revenueCents - profitCents),
    );
  }

  private mergeRankProduct(
    row: SaleOrderItemRow,
    itemRevenueCents: number,
    itemProfitCents: number,
  ): void {
    const displayName = resolveProfitProductName(row);
    const rankKey =
      displayName !== row.productName
        ? `space:${displayName}`
        : row.productId !== null
          ? String(row.productId)
          : `snapshot:${displayName}`;
    const current = this.rankMap.get(rankKey);

    if (current) {
      current.quantity += row.quantity;
      current.totalProfitCents += itemProfitCents;
      current.totalRevenueCents += itemRevenueCents;
      if (!current.image && row.image) {
        current.image = row.image;
      }
      return;
    }

    const image = toOptionalMediaText(row.image);
    this.rankMap.set(rankKey, {
      id: rankKey,
      name: displayName,
      category: row.categoryName,
      price: Money.fromDbCents(toCents(row.salePrice)),
      profitPerUnit: Money.fromDbCents(toCents(row.profit)),
      quantity: row.quantity,
      totalProfitCents: itemProfitCents,
      totalRevenueCents: itemRevenueCents,
      ...(image ? { image } : {}),
    });
  }

  private buildRankMap(): Map<string, AggregatedRankProduct> {
    const result = new Map<string, AggregatedRankProduct>();
    for (const item of this.rankMap.values()) {
      result.set(item.id, {
        id: item.id,
        name: item.name,
        category: item.category,
        price: item.price,
        profitPerUnit: item.profitPerUnit,
        quantity: item.quantity,
        totalProfit: Money.fromDbCents(item.totalProfitCents),
        totalRevenue: Money.fromDbCents(item.totalRevenueCents),
        ...(item.image ? { image: item.image } : {}),
      });
    }
    return result;
  }
}

/** 裸整数分成本累加器 */
export class CostStreamAccumulator {
  private totalCostCents = 0;
  private readonly dailyCostMap = new Map<number, number>();
  private readonly categoryCostMap = new Map<CostCategory, number>();

  constructor(private readonly options: CostStreamOptions) {}

  accumulateRow(row: CostRecordRow, timestamp: number): void {
    const amountCents = toCents(row.amount);
    this.totalCostCents += amountCents;

    if (!this.options.daily && !this.options.category) {
      return;
    }
    if (this.options.daily) {
      const dayStart = getShanghaiDayStartMs(timestamp);
      this.dailyCostMap.set(
        dayStart,
        (this.dailyCostMap.get(dayStart) ?? 0) + amountCents,
      );
    }
    if (this.options.category) {
      this.categoryCostMap.set(
        row.category,
        (this.categoryCostMap.get(row.category) ?? 0) + amountCents,
      );
    }
  }

  toResult(): CostAggregationResult {
    return {
      totalCost: Money.fromDbCents(this.totalCostCents),
      dailyCostMap: this.options.daily
        ? toMoneyMap(this.dailyCostMap)
        : new Map<number, Money>(),
      categoryCostMap: this.options.category
        ? toMoneyMap(this.categoryCostMap)
        : new Map<CostCategory, Money>(),
    };
  }
}

/**
 * 消费一个已闭合的「同一 order.date 毫秒时间戳」行窗口。
 *
 * 先按 orderId 分桶做自助下单配对（桶内行序即全局 id ASC 顺序，与全量配对等价），
 * 再按窗口原始到达顺序遍历累加，确保 rankMap 首行快照与各 Map 插入顺序与全量数组一致。
 * 订单去重只在窗口内进行：同一订单只有唯一 order.date，不同 dateMs 窗口的 order.id
 * 集合互不相交，故窗口内「有合格存活行」的订单数之和恒等于全局 seenOrderIds.size，
 * 无需常驻全局订单 ID Set，窗口结束临时 Set 即释放。
 */
function consumeSaleDateBucket(
  acc: SalesStreamAccumulator,
  rows: SaleOrderItemRow[],
  range: ProfitDateRange,
): void {
  if (rows.length === 0) {
    return;
  }
  const groupsByOrderId = new Map<number, SaleOrderItemRow[]>();
  for (const row of rows) {
    const group = groupsByOrderId.get(row.order.id);
    if (group) {
      group.push(row);
    } else {
      groupsByOrderId.set(row.order.id, [row]);
    }
  }

  const excludedItemIds = new Set<number>();
  for (const group of groupsByOrderId.values()) {
    for (const index of resolveSelfOrderExcludedIndexes(group)) {
      excludedItemIds.add(group[index].id);
    }
  }

  const countedOrderIds = new Set<number>();
  for (const row of rows) {
    if (excludedItemIds.has(row.id) || !isEligibleSaleRow(row)) {
      continue;
    }
    const timestamp = row.order.date.getTime();
    if (isInRange(timestamp, range)) {
      countedOrderIds.add(row.order.id);
      acc.accumulateRow(row, timestamp);
    }
  }
  acc.addOrderCount(countedOrderIds.size);
}

/**
 * 游标逐页拉取销售行并流式聚合。
 *
 * 排序为 (order.date ASC, id ASC)：相同 order.date 的所有行必定连续到达（组内按 id ASC），
 * 只有遇到严格更大的 order.date 时，上一 dateMs 窗口内的订单才确定完整闭合。
 * 因此暂存窗口（carry）天然支持同一订单跨任意多页，且兼容多个订单共享同一毫秒时间戳
 * 导致同订单行在 id 排序下交错出现的场景；常规情况窗口内仅一单几行，内存为 O(1) 页级。
 */
export async function streamAggregateSales(
  fetchPage: SalePageFetcher,
  range: ProfitDateRange,
  pageSize: number,
  options: SalesStreamOptions,
): Promise<SalesAggregationResult> {
  const acc = new SalesStreamAccumulator(options);
  let buffer: SaleOrderItemRow[] = [];
  let bufferDateMs: number | null = null;
  let cursor: ProfitStreamCursor | null = null;

  while (true) {
    const page = await fetchPage(cursor);
    for (const row of page) {
      const dateMs = row.order.date.getTime();
      if (bufferDateMs !== null && dateMs !== bufferDateMs) {
        consumeSaleDateBucket(acc, buffer, range);
        buffer = [];
      }
      buffer.push(row);
      bufferDateMs = dateMs;
    }
    if (page.length < pageSize) {
      break;
    }
    const last = page[page.length - 1];
    cursor = { date: last.order.date, id: last.id };
  }

  consumeSaleDateBucket(acc, buffer, range);
  return acc.toResult();
}

/** 游标逐页拉取成本行并流式聚合（无跨行配对，逐页处理完即释放行引用） */
export async function streamAggregateCosts(
  fetchPage: CostPageFetcher,
  range: ProfitDateRange,
  pageSize: number,
  options: CostStreamOptions,
): Promise<CostAggregationResult> {
  const acc = new CostStreamAccumulator(options);
  let cursor: ProfitStreamCursor | null = null;

  while (true) {
    const page = await fetchPage(cursor);
    for (const row of page) {
      const timestamp = row.date.getTime();
      if (isInRange(timestamp, range)) {
        acc.accumulateRow(row, timestamp);
      }
    }
    if (page.length < pageSize) {
      break;
    }
    const last = page[page.length - 1];
    cursor = { date: last.date, id: last.id };
  }

  return acc.toResult();
}
