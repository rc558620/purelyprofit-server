import { Prisma } from '@prisma/client';
import type { PrismaService } from '../../../prisma/prisma.service';
import { aggregateCosts, aggregateSales } from './profit-detail.domain';
import {
  fetchAndAggregateProfitSnapshot,
  fetchProfitRows,
} from './profit-detail.query';
import type {
  CostRecordRow,
  ProfitAccessibleRange,
  ProfitPreviousTotals,
  SaleOrderItemRow,
} from './profit-detail.types';

const STORE_ID = 18;
const RANGE: ProfitAccessibleRange = {
  start: Date.UTC(2026, 4, 1, 0, 0, 0),
  end: Date.UTC(2026, 4, 31, 23, 59, 59, 999),
  clamped: false,
  empty: false,
};
const PREV_TOTALS: ProfitPreviousTotals = {
  revenueCents: 123456,
  profitCents: 45678,
  goodsCostCents: 77778,
  orderCount: 42,
  totalCostCents: 23456,
};

type Tuple<T> = [number, number, T];
type CostRowWithSource = CostRecordRow & { sourceType?: string };
type MockArgs = { where: Record<string, unknown>; take?: number };

/** 二分找第一个严格大于 (dateMs, id) 的下标；传 id=-1 时可定位首个 dateMs >= 给定值的行 */
function upperBoundTuple<T>(
  tuples: Array<Tuple<T>>,
  dateMs: number,
  id: number,
): number {
  let lo = 0;
  let hi = tuples.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const item = tuples[mid];
    if (item[0] < dateMs || (item[0] === dateMs && item[1] <= id)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** 模拟 Prisma keyset 分页：按 (date, id) 升序，应用 date 区间与 sourceType 过滤，游标不丢不重 */
function createMockPrisma(
  rawSales: SaleOrderItemRow[],
  rawCosts: CostRowWithSource[],
) {
  const sales: Tuple<SaleOrderItemRow>[] = rawSales
    .map((r) => [r.order.date.getTime(), r.id, r] as Tuple<SaleOrderItemRow>)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const costs: Tuple<CostRowWithSource>[] = rawCosts
    .map((r) => [r.date.getTime(), r.id, r] as Tuple<CostRowWithSource>)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);

  const page = <T>(
    tuples: Array<Tuple<T>>,
    range: { gte?: Date; lte?: Date },
    cursor: { dateMs: number; id: number } | undefined,
    take: number,
    accept: (row: T) => boolean = () => true,
  ): T[] => {
    const start = cursor
      ? upperBoundTuple(tuples, cursor.dateMs, cursor.id)
      : upperBoundTuple(tuples, (range.gte?.getTime() ?? -8.64e15) - 1, -1);
    const endMs = range.lte?.getTime() ?? 8.64e15;
    const out: T[] = [];
    for (let i = start; i < tuples.length && out.length < take; i += 1) {
      if (tuples[i][0] > endMs) break;
      if (accept(tuples[i][2])) out.push(tuples[i][2]);
    }
    return out;
  };

  const findSales = jest.fn((args: MockArgs) => {
    const order = args.where.order as { date: { gte?: Date; lte?: Date } };
    const or = args.where.OR as
      | Array<{ order?: { date?: Date }; id?: { gt: number } }>
      | undefined;
    const cursor = or
      ? { dateMs: or[1].order!.date!.getTime(), id: or[1].id!.gt }
      : undefined;
    return Promise.resolve(
      page(sales, order.date, cursor, args.take ?? sales.length),
    );
  });

  const findCosts = jest.fn((args: MockArgs) => {
    const range = args.where.date as { gte?: Date; lte?: Date };
    const or = args.where.OR as
      | Array<{ date: Date; id: { gt: number } }>
      | undefined;
    const cursor = or
      ? { dateMs: or[1].date.getTime(), id: or[1].id.gt }
      : undefined;
    const notSource = (args.where.sourceType as { not?: string } | undefined)
      ?.not;
    return Promise.resolve(
      page(
        costs,
        range,
        cursor,
        args.take ?? costs.length,
        (r) => r.sourceType !== notSource,
      ),
    );
  });

  const prisma = {
    $queryRaw: jest.fn(() =>
      Promise.resolve([
        {
          revenue: new Prisma.Decimal(PREV_TOTALS.revenueCents),
          profit: new Prisma.Decimal(PREV_TOTALS.profitCents),
          goods_cost: new Prisma.Decimal(PREV_TOTALS.goodsCostCents),
          order_count: BigInt(PREV_TOTALS.orderCount),
          total_cost: new Prisma.Decimal(PREV_TOTALS.totalCostCents),
        },
      ]),
    ),
    saleOrderItem: { findMany: findSales },
    costRecord: { findMany: findCosts },
  };
  return prisma as unknown as PrismaService & typeof prisma;
}

const entriesCents = <K>(map: Map<K, { toDbCents(): number }>) =>
  Array.from(map, ([k, v]) => [k, v.toDbCents()]);

/** 纯 JSON 序列化：Money 转分，Map 按插入顺序展开（验证所有标量、Map 值、rank 字段与插入顺序） */
const serializeSales = (r: ReturnType<typeof aggregateSales>) => ({
  revenue: r.revenue.toDbCents(),
  totalProfit: r.totalProfit.toDbCents(),
  goodsCost: r.goodsCost.toDbCents(),
  orderCount: r.orderCount,
  dailyRevenueMap: entriesCents(r.dailyRevenueMap),
  dailyProfitMap: entriesCents(r.dailyProfitMap),
  dailyGoodsCostMap: entriesCents(r.dailyGoodsCostMap),
  rankMap: Array.from(r.rankMap, ([key, p]) => [
    key,
    p.id,
    p.name,
    p.category,
    p.price.toDbCents(),
    p.profitPerUnit.toDbCents(),
    p.quantity,
    p.totalRevenue.toDbCents(),
    p.totalProfit.toDbCents(),
    'image' in p,
    p.image ?? null,
  ]),
});

const serializeCosts = (r: ReturnType<typeof aggregateCosts>) => ({
  totalCost: r.totalCost.toDbCents(),
  dailyCostMap: entriesCents(r.dailyCostMap),
  categoryCostMap: entriesCents(r.categoryCostMap),
});

const serializeSnapshot = (s: {
  currentSales: ReturnType<typeof aggregateSales>;
  currentCosts: ReturnType<typeof aggregateCosts>;
  previousTotals: ProfitPreviousTotals;
}) => ({
  currentSales: serializeSales(s.currentSales),
  currentCosts: serializeCosts(s.currentCosts),
  previousTotals: s.previousTotals,
});

/** 合成 300 行跨天/跨订单（含自助下单抵扣、区间外行、采购成本）明细用于 Prisma 接线对拍 */
function buildDbFixture() {
  const sales: SaleOrderItemRow[] = [];
  for (let i = 0; i < 300; i += 1) {
    const oid = 100 + Math.floor(i / 5);
    // 同一订单 oid 共享唯一 order.date（符合 sale_orders 关联列事实）
    const ms = RANGE.start + ((oid * 7) % 30) * 86_400_000 + (oid % 3) * 1000;
    sales.push({
      id: i + 1,
      productId: i % 7 === 0 ? null : (i % 12) + 1,
      productName:
        i % 5 === 0
          ? '柠檬茶 · 自助下单抵扣'
          : i % 3 === 0
            ? '柠檬茶（团购券）'
            : '柠檬茶',
      categoryName: i % 3 === 0 && i % 5 !== 0 ? '团购券' : '饮品',
      salePrice: new Prisma.Decimal(1000 + (i % 5) * 100) as unknown as number,
      profit: new Prisma.Decimal(300 + (i % 5) * 30) as unknown as number,
      quantity: (i % 3) + 1,
      image: null,
      order: { id: oid, date: new Date(ms), spaceSession: null },
    });
  }
  sales.push({
    ...sales[0],
    id: 9991,
    order: {
      id: 990,
      date: new Date(RANGE.end + 1000),
      spaceSession: null,
    },
  });

  const costs: CostRowWithSource[] = Array.from({ length: 60 }, (_, i) => ({
    id: i + 1,
    category: i % 3 === 0 ? 'rent' : i % 3 === 1 ? 'salary' : 'utilities',
    amount: new Prisma.Decimal(1000 + i * 13) as unknown as number,
    date: new Date(RANGE.start + i * 43_200_000),
    sourceType: i % 4 === 0 ? 'purchase' : 'manual',
  }));
  return { sales, costs };
}

async function buildOracle(
  prisma: PrismaService,
  previousRange: ProfitAccessibleRange | null,
  daily: boolean,
) {
  const { saleRows, costRows, previousTotals } = await fetchProfitRows(
    prisma,
    STORE_ID,
    RANGE,
    previousRange,
  );
  return serializeSnapshot({
    currentSales: aggregateSales(saleRows, RANGE.start, RANGE.end, { daily }),
    currentCosts: aggregateCosts(costRows, RANGE.start, RANGE.end, {
      daily,
      category: daily,
    }),
    previousTotals,
  });
}

describe('fetchAndAggregateProfitSnapshot（生产流式查询入口）与旧 fetchProfitRows 路径对拍', () => {
  it('在 pageSize=1/2/3/7/13/10,000、daily=true/false、previousRange 有/无下逐字段完全相等', async () => {
    const { sales, costs } = buildDbFixture();
    for (const daily of [true, false]) {
      for (const previousRange of [RANGE, null] as const) {
        const expected = await buildOracle(
          createMockPrisma(sales, costs),
          previousRange,
          daily,
        );
        for (const pageSize of [1, 2, 3, 7, 13, 10_000]) {
          const prisma = createMockPrisma(sales, costs);
          const actual = await fetchAndAggregateProfitSnapshot(
            prisma,
            STORE_ID,
            RANGE,
            previousRange,
            { daily, pageSize },
          );
          expect(serializeSnapshot(actual)).toEqual(expected);
          if (previousRange === null) {
            expect(actual.previousTotals.orderCount).toBe(0);
            expect(actual.previousTotals.revenueCents).toBe(0);
            expect(prisma.$queryRaw).not.toHaveBeenCalled();
          } else {
            expect(actual.previousTotals).toEqual(PREV_TOTALS);
            expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
          }
          expect(prisma.saleOrderItem.findMany).toHaveBeenCalledWith(
            expect.objectContaining({ take: pageSize }),
          );
        }
      }
    }
  });

  it('游标页数与边界：空数组只查 1 页、满页整数倍需多拉空页才结束、跨页区间裁剪透传', async () => {
    for (const pageSize of [1, 2, 3, 7]) {
      const emptyPrisma = createMockPrisma([], []);
      const empty = await fetchAndAggregateProfitSnapshot(
        emptyPrisma,
        STORE_ID,
        RANGE,
        null,
        { daily: true, pageSize },
      );
      expect(emptyPrisma.saleOrderItem.findMany).toHaveBeenCalledTimes(1);
      expect(empty.currentSales.orderCount).toBe(0);

      const rows = buildDbFixture()
        .sales.slice(0, 12)
        .map((r, i) => ({
          ...r,
          order: {
            ...r.order,
            id: 500,
            date: new Date(RANGE.start + i * 1000),
          },
        }));
      const prisma = createMockPrisma(rows, []);
      const actual = await fetchAndAggregateProfitSnapshot(
        prisma,
        STORE_ID,
        RANGE,
        null,
        { daily: true, pageSize },
      );
      const expectedCalls = Math.floor(12 / pageSize) + 1;
      expect(prisma.saleOrderItem.findMany).toHaveBeenCalledTimes(
        expectedCalls,
      );
      expect(actual.currentSales.revenue.toDbCents()).toBe(
        aggregateSales(rows, RANGE.start, RANGE.end).revenue.toDbCents(),
      );
    }

    // 子区间裁剪（如套餐有效期裁剪后范围）：流式结果与 oracle 在该子区间内一致
    const subRange: ProfitAccessibleRange = {
      start: RANGE.start + 3 * 86_400_000,
      end: RANGE.start + 10 * 86_400_000,
      clamped: true,
      empty: false,
    };
    const { sales, costs } = buildDbFixture();
    const oraclePrisma = createMockPrisma(sales, costs);
    const { saleRows, costRows } = await fetchProfitRows(
      oraclePrisma,
      STORE_ID,
      subRange,
      subRange,
    );
    const streamResult = await fetchAndAggregateProfitSnapshot(
      createMockPrisma(sales, costs),
      STORE_ID,
      subRange,
      subRange,
      { daily: true, pageSize: 7 },
    );
    expect(serializeSales(streamResult.currentSales)).toEqual(
      serializeSales(aggregateSales(saleRows, subRange.start, subRange.end)),
    );
    expect(serializeCosts(streamResult.currentCosts)).toEqual(
      serializeCosts(
        aggregateCosts(costRows, subRange.start, subRange.end, {
          daily: true,
          category: true,
        }),
      ),
    );
  });
});
