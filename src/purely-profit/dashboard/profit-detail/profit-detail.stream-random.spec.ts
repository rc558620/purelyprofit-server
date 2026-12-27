import { Prisma } from '@prisma/client';
import { aggregateCosts, aggregateSales } from './profit-detail.domain';
import {
  streamAggregateCosts,
  streamAggregateSales,
  type ProfitStreamCursor,
} from './profit-detail.stream-accumulator';
import type {
  CostAggregationResult,
  CostRecordRow,
  SaleOrderItemRow,
  SalesAggregationResult,
} from './profit-detail.types';

/** 50 组固定种子伪随机大场景：每组 2,000~5,000 行，覆盖 5 种小 pageSize 与 daily 开关 */
const RANGE = {
  start: Date.UTC(2026, 4, 1, 16, 0, 0),
  end: Date.UTC(2026, 5, 15, 15, 59, 59, 999),
};

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const orderRef = (id: number, dateMs: number, spaceName?: string) => ({
  id,
  date: new Date(dateMs),
  spaceSession: spaceName ? { space: { name: spaceName } } : null,
});

const moneyField = (cents: number, asDecimal: boolean): number =>
  asDecimal ? (new Prisma.Decimal(cents) as unknown as number) : cents;

function saleRow(
  id: number,
  orderId: number,
  dateMs: number,
  overrides: Partial<SaleOrderItemRow>,
): SaleOrderItemRow {
  return {
    id,
    productId: 1,
    productName: '柠檬茶',
    categoryName: '饮品',
    salePrice: 1000,
    profit: 400,
    quantity: 1,
    image: null,
    order: orderRef(orderId, dateMs),
    ...overrides,
  };
}

const entriesCents = <K>(map: Map<K, { toDbCents(): number }>) =>
  Array.from(map, ([k, v]) => [k, v.toDbCents()]);

const serializeSales = (r: SalesAggregationResult) => ({
  revenue: r.revenue.toDbCents(),
  totalProfit: r.totalProfit.toDbCents(),
  goodsCost: r.goodsCost.toDbCents(),
  orderCount: r.orderCount,
  dailyRevenueMap: entriesCents(r.dailyRevenueMap),
  dailyProfitMap: entriesCents(r.dailyProfitMap),
  dailyGoodsCostMap: entriesCents(r.dailyGoodsCostMap),
  rankMap: Array.from(r.rankMap, ([key, p]) => ({
    key,
    id: p.id,
    name: p.name,
    category: p.category,
    price: p.price.toDbCents(),
    profitPerUnit: p.profitPerUnit.toDbCents(),
    quantity: p.quantity,
    totalProfit: p.totalProfit.toDbCents(),
    totalRevenue: p.totalRevenue.toDbCents(),
    hasImageKey: 'image' in p,
    image: p.image ?? null,
  })),
});

const serializeCosts = (r: CostAggregationResult) => ({
  totalCost: r.totalCost.toDbCents(),
  dailyCostMap: entriesCents(r.dailyCostMap),
  categoryCostMap: entriesCents(r.categoryCostMap),
});

/** 在预排序 (dateMs, id) 数组上做精确 keyset 分页，模拟 DB 返回满页或尾页 */
function buildCursorPageFetcher<T>(
  items: T[],
  getDate: (row: T) => Date,
  getId: (row: T) => number,
): (cursor: ProfitStreamCursor | null, pageSize: number) => Promise<T[]> {
  const tuples = items
    .map((row) => ({
      dateMs: getDate(row).getTime(),
      id: getId(row),
      row,
    }))
    .sort((a, b) => a.dateMs - b.dateMs || a.id - b.id);

  return (cursor, pageSize) => {
    let lo = 0;
    let hi = tuples.length;
    if (cursor) {
      const keyMs = cursor.date.getTime();
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        const item = tuples[mid];
        if (
          item.dateMs < keyMs ||
          (item.dateMs === keyMs && item.id <= cursor.id)
        ) {
          lo = mid + 1;
        } else {
          hi = mid;
        }
      }
    }
    return Promise.resolve(tuples.slice(lo, lo + pageSize).map((t) => t.row));
  };
}

function buildRandomScenario(seed: number) {
  const rng = mulberry32(seed);
  const pick = <T>(arr: readonly T[]): T => arr[Math.floor(rng() * arr.length)];
  const int = (min: number, max: number) =>
    min + Math.floor(rng() * (max - min + 1));
  const spanStart = Date.UTC(2026, 4, 1, 16, 0, 0);
  const spanDays = 45;
  // 共享时间戳池：35% 订单落在同一批毫秒级时间戳上，制造同 order.date 跨订单行交错
  const sharedTimestamps = Array.from(
    { length: 24 },
    () =>
      Math.floor((spanStart + rng() * spanDays * 86_400_000) / 60000) * 60000,
  );
  const names = [
    { name: '柠檬茶', category: '饮品', productId: 1 },
    { name: '柠檬茶', category: '饮品', productId: 1 },
    { name: '美式咖啡', category: '饮品', productId: 2 },
    { name: '美式咖啡（大杯）', category: '饮品', productId: 3 },
    { name: '美式咖啡 · 自助下单抵扣', category: null, productId: null },
    { name: '柠檬茶 · 自助下单抵扣', category: null, productId: null },
    { name: '预付款', category: null, productId: null },
    { name: '续费抵扣', category: null, productId: null },
    { name: '夏日特调（团购券）', category: '团购券', productId: null },
    { name: '商家券（团购券）', category: '饮品', productId: 4 },
    { name: '双人餐（团购套餐）', category: '团购套餐', productId: null },
    { name: '空间费用（按小时）', category: '空间', productId: null },
    { name: '台位费（固定）', category: '空间', productId: null },
  ] as const;
  const categories = [
    'rent',
    'salary',
    'utilities',
    'marketing',
    'equipment',
    'other',
  ] as const;

  const orderCount = int(650, 1100);
  const targetRows = int(2000, 5000);
  const sales: SaleOrderItemRow[] = [];
  let nextItemId = 1;
  for (
    let orderId = 1;
    orderId <= orderCount && sales.length < targetRows;
    orderId += 1
  ) {
    const dateMs =
      rng() < 0.35
        ? pick(sharedTimestamps)
        : Math.floor(spanStart + rng() * spanDays * 86_400_000);
    // 前若干大单（15~40 行）在小 pageSize=1/2/3 下横跨 2~多页，其余 1~7 行
    const itemCount =
      orderId <= Math.ceil(targetRows / 40) ? int(15, 40) : int(1, 7);
    const spaceName = rng() < 0.4 ? `包间${int(1, 8)}` : undefined;
    for (let k = 0; k < itemCount && sales.length < targetRows; k += 1) {
      const spec = pick(names);
      const price = rng() < 0.12 ? 0 : int(200, 18800);
      sales.push(
        saleRow(nextItemId++, orderId, dateMs, {
          productId: spec.productId,
          productName: spec.name,
          categoryName: spec.category as string,
          salePrice: moneyField(price, rng() < 0.6),
          profit: moneyField(int(-300, price + 500), rng() < 0.6),
          quantity: int(1, 3),
          image:
            rng() < 0.7
              ? null
              : rng() < 0.1
                ? 'blob:tmp'
                : `https://img/${spec.productId}.png`,
          order: orderRef(orderId, dateMs, spaceName),
        }),
      );
    }
  }

  const costCount = int(120, 450);
  const costs: CostRecordRow[] = Array.from({ length: costCount }, (_, i) => ({
    id: 5000 + i,
    date: new Date(Math.floor(spanStart + rng() * spanDays * 86_400_000)),
    category: pick(categories),
    amount: moneyField(int(100, 200000), rng() < 0.5),
  }));
  return { sales, costs };
}

const SMALL_PAGE_SIZES = [1, 2, 3, 7, 13];

describe('profit-detail 流式累加器 50 组固定种子随机大场景逐字段对拍', () => {
  it.each(Array.from({ length: 50 }, (_, i) => i + 1))(
    '随机场景 #%i：2,000~5,000 行 × daily=true/false × pageSize=1/2/3/7/13 与 aggregateSales/aggregateCosts 完全相等',
    async (index) => {
      const raw = buildRandomScenario(20261227 + index * 997);
      // 与真实 DB 的 orderBy 完全一致：销售行按 (order.date ASC, id ASC)，成本行按 (date ASC, id ASC)
      const sales = [...raw.sales].sort(
        (a, b) =>
          a.order.date.getTime() - b.order.date.getTime() || a.id - b.id,
      );
      const costs = [...raw.costs].sort(
        (a, b) => a.date.getTime() - b.date.getTime() || a.id - b.id,
      );
      expect(sales.length).toBeGreaterThanOrEqual(2000);
      expect(sales.length).toBeLessThanOrEqual(5000);

      const fetchSales = buildCursorPageFetcher(
        sales,
        (r) => r.order.date,
        (r) => r.id,
      );
      const fetchCosts = buildCursorPageFetcher(
        costs,
        (r) => r.date,
        (r) => r.id,
      );

      for (const daily of [true, false]) {
        const expectedSales = aggregateSales(sales, RANGE.start, RANGE.end, {
          daily,
        });
        const expectedCosts = aggregateCosts(costs, RANGE.start, RANGE.end, {
          daily,
          category: daily,
        });
        // 默认页大小单页路径对拍一次
        const defaultPageSales = await streamAggregateSales(
          (cursor) => fetchSales(cursor, 10_000),
          RANGE,
          10_000,
          { daily },
        );
        expect(serializeSales(defaultPageSales)).toEqual(
          serializeSales(expectedSales),
        );

        for (const pageSize of SMALL_PAGE_SIZES) {
          const [actualSales, actualCosts] = await Promise.all([
            streamAggregateSales(
              (cursor) => fetchSales(cursor, pageSize),
              RANGE,
              pageSize,
              { daily },
            ),
            streamAggregateCosts(
              (cursor) => fetchCosts(cursor, pageSize),
              RANGE,
              pageSize,
              { daily, category: daily },
            ),
          ]);
          expect(serializeSales(actualSales)).toEqual(
            serializeSales(expectedSales),
          );
          expect(serializeCosts(actualCosts)).toEqual(
            serializeCosts(expectedCosts),
          );
        }
      }
    },
    60_000,
  );
});
