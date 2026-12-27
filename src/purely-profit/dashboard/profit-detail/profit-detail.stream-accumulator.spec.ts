import { Prisma } from '@prisma/client';
import { aggregateCosts, aggregateSales } from './profit-detail.domain';
import {
  streamAggregateCosts,
  streamAggregateSales,
} from './profit-detail.stream-accumulator';
import type {
  CostAggregationResult,
  CostRecordRow,
  ProfitDateRange,
  SaleOrderItemRow,
  SalesAggregationResult,
} from './profit-detail.types';

const RANGE: ProfitDateRange = {
  start: Date.UTC(2026, 3, 30, 16, 0, 0, 0),
  end: Date.UTC(2026, 5, 30, 15, 59, 59, 999),
};

const p = (cents: number) => new Prisma.Decimal(cents);
const centsField = (cents: number, asDecimal: boolean): number =>
  asDecimal ? (p(cents) as unknown as number) : cents;

const orderRef = (id: number, dateMs: number, spaceName?: string) => ({
  id,
  date: new Date(dateMs),
  spaceSession: spaceName ? { space: { name: spaceName } } : null,
});

type RowSpec = [
  id: number,
  orderId: number,
  ms: number,
  name: string,
  price: number,
  profit: number,
  productId?: number | null,
  categoryName?: string | null,
  image?: string | null,
  quantity?: number,
  spaceName?: string,
];

const fromSpecs = (specs: RowSpec[]): SaleOrderItemRow[] =>
  specs.map((s) => ({
    id: s[0],
    productId: s[6] ?? null,
    productName: s[3],
    categoryName: (s[7] === undefined ? '饮品' : s[7]) as string,
    // 交替覆盖 Prisma.Decimal 与裸 number 两种入参形态
    salePrice: centsField(s[4], s[0] % 3 !== 0),
    profit: centsField(s[5], s[0] % 3 === 0),
    quantity: s[9] ?? 1,
    image: s[8] ?? null,
    order: orderRef(s[1], s[2], s[10]),
  }));

const costRow = (
  id: number,
  dateMs: number,
  category: CostRecordRow['category'],
  amountCents: number,
): CostRecordRow => ({
  id,
  category,
  amount: p(amountCents) as unknown as number,
  date: new Date(dateMs),
});

const entriesCents = <K>(map: Map<K, { toDbCents(): number }>) =>
  Array.from(map, ([k, v]) => [k, v.toDbCents()]);

/** 纯 JSON 序列化：Money 转分，Map 按插入顺序展开（顺带验证排行同分 tie-break 顺序一致） */
const serializeSales = (r: SalesAggregationResult) => ({
  revenue: r.revenue.toDbCents(),
  totalProfit: r.totalProfit.toDbCents(),
  goodsCost: r.goodsCost.toDbCents(),
  orderCount: r.orderCount,
  dailyRevenueMap: entriesCents(r.dailyRevenueMap),
  dailyProfitMap: entriesCents(r.dailyProfitMap),
  dailyGoodsCostMap: entriesCents(r.dailyGoodsCostMap),
  rankMap: Array.from(r.rankMap, ([key, item]) => ({
    key,
    id: item.id,
    name: item.name,
    category: item.category,
    price: item.price.toDbCents(),
    profitPerUnit: item.profitPerUnit.toDbCents(),
    quantity: item.quantity,
    totalProfit: item.totalProfit.toDbCents(),
    totalRevenue: item.totalRevenue.toDbCents(),
    hasImageKey: 'image' in item,
    image: item.image ?? null,
  })),
});

const serializeCosts = (r: CostAggregationResult) => ({
  totalCost: r.totalCost.toDbCents(),
  dailyCostMap: entriesCents(r.dailyCostMap),
  categoryCostMap: entriesCents(r.categoryCostMap),
});

/** 预排序后按游标分页拉取（模拟 DB 逐页返回，满页结束后补一个空页） */
function makePageFetcher<T>(rows: T[], pageSize: number) {
  const pages: T[][] = [];
  for (let i = 0; i < rows.length; i += pageSize) {
    pages.push(rows.slice(i, i + pageSize));
  }
  pages.push([]);
  let index = 0;
  return () => Promise.resolve(pages[index++] ?? []);
}

function buildBusinessCases() {
  const day1 = Date.UTC(2026, 4, 10, 16, 0, 0); // 上海 5/11 00:00
  const day2 = day1 + 86_400_000 - 1; // 上海 5/11 23:59:59.999
  const day3 = day1 + 86_400_000; // 上海 5/12 00:00:00.000
  const ded = ' · 自助下单抵扣';

  // 订单 1：抵扣行 id 更小排在正向行之前；订单 2：跨订单不互配、规格前缀、预付款/续费抵扣
  const pairSales = fromSpecs([
    [2, 1, day1, `商品A${ded}`, 1000, 500],
    [3, 1, day1, `商品A${ded}`, 1000, 999],
    [10, 1, day1, '商品A', 1000, 300],
    [11, 1, day1, '商品A', 1000, 500],
    [12, 1, day1, '商品A', 1000, 300],
    [13, 1, day1, '商品A', 1000, 100],
    [14, 1, day1, `商品A${ded}`, 888, 100],
    [15, 1, day1, '商品A', 1000, 700, null, null, null, 2],
    [20, 2, day1 + 1000, `橙汁${ded}`, 1200, 600],
    [21, 2, day1 + 1000, '橙汁（大杯）', 1200, 600],
    [22, 2, day1 + 1000, '橙汁', 1200, 600],
    [23, 2, day1 + 1000, '预付款', -5000, -5000],
    [24, 2, day1 + 1000, '续费抵扣', 5000, 0],
  ]);

  const rankSales = fromSpecs([
    [31, 3, day2, '拿铁', 1800, 900, 10],
    [32, 4, day3, '拿铁', 2000, 1000, 10, '饮品', 'https://img/latte.jpg'],
    [33, 5, day3 + 1, '美式', 1500, 800, 11, '饮品', 'blob:local-1'],
    [34, 6, day3 + 2, '美式', 1600, 850, 11, '饮品', 'https://img/amer.jpg'],
    [35, 7, day3 + 3, '手作蛋糕', 2200, -200, null, '甜品', null, 3],
    // 同一订单 8 的所有行共享同一 order.date（符合 sale_orders 外键事实表关系）
    [36, 8, day3 + 4, '分手大师（团购券）', 18870, 10870, null, '团购券'],
    [37, 8, day3 + 4, '周末特惠（团购券）', 3000, 1500, 22],
    [38, 8, day3 + 4, '无分类券面（团购券）', 2000, 1000, null, null],
    [39, 8, day3 + 4, '三人畅玩（团购套餐）', 8800, 5000, null, '团购套餐'],
    [40, 8, day3 + 4, '四人畅玩（团购套餐）', 9900, 5000, 23, '套餐'],
    [41, 8, day3 + 4, '空间费用（按小时）', 5000, 5000, null, '空间'],
    [42, 8, day3 + 4, '空间费用 2小时', 3000, 3000],
    [
      43,
      11,
      day3 + 11,
      '台位费（固定）',
      6000,
      6000,
      null,
      '空间',
      null,
      1,
      'A房',
    ],
    [
      44,
      9,
      day3 + 12,
      '台位费（固定）',
      8000,
      8000,
      null,
      '空间',
      null,
      1,
      'B房',
    ],
    [45, 10, day3 + 13, '台位费', 4500, 4500, null, '空间', null, 1, 'C室'],
  ]);

  // 多订单共享同一毫秒 order.date 且 id 交错：同 orderId 的行在全量数组里并不连续
  const interleavedSales = fromSpecs([
    [51, 201, day1, '交错茶', 1111, 400, 50],
    [52, 202, day1, '交错茶', 2222, 700, 50],
    [53, 202, day1, '交错茶', 3333, 900, 50],
    [54, 201, day1, `交错茶${ded}`, 1111, 400],
    [55, 203, day1, '交错茶', 4444, 1000, 50],
    [56, 202, day1, `交错茶${ded}`, 2222, 700],
    [57, 204, day1 + 1, '窗口闭合品', 500, 200, 60],
  ]);

  const costs = [
    costRow(1, day1, 'rent', 12000),
    costRow(2, day1 + 1, 'salary', 45000),
    costRow(3, day2, 'utilities', 3200),
    costRow(4, day3, 'marketing', 1500),
    costRow(5, day3 + 1, 'other', -500),
  ];
  return { pairSales, rankSales, interleavedSales, costs };
}

describe('纯流式聚合器 streamAggregateSales/Costs 与全量数组逐字段对拍', () => {
  it('业务场景 × daily=true/false × pageSize=1/2/3/7/13 逐字段完全相等（含跨页 carry 与交错订单）', async () => {
    const cases = buildBusinessCases();
    const groups = [cases.pairSales, cases.rankSales, cases.interleavedSales];
    const costsSorted = [...cases.costs].sort(
      (a, b) => a.date.getTime() - b.date.getTime() || a.id - b.id,
    );
    for (const rawRows of groups) {
      const rows = [...rawRows].sort(
        (a, b) =>
          a.order.date.getTime() - b.order.date.getTime() || a.id - b.id,
      );
      for (const daily of [true, false]) {
        const expectedSales = aggregateSales(rows, RANGE.start, RANGE.end, {
          daily,
        });
        const expectedCosts = aggregateCosts(
          costsSorted,
          RANGE.start,
          RANGE.end,
          {
            daily,
            category: daily,
          },
        );
        for (const pageSize of [1, 2, 3, 7, 13]) {
          const sales = await streamAggregateSales(
            makePageFetcher(rows, pageSize),
            RANGE,
            pageSize,
            { daily },
          );
          const costs = await streamAggregateCosts(
            makePageFetcher(costsSorted, pageSize),
            RANGE,
            pageSize,
            { daily, category: daily },
          );
          expect(serializeSales(sales)).toEqual(serializeSales(expectedSales));
          expect(serializeCosts(costs)).toEqual(serializeCosts(expectedCosts));
        }
      }
    }
  });

  it('业务锚点：配对手算值、券面/套餐/空间费用只剔排行不剔金额、首行快照与补图', () => {
    const cases = buildBusinessCases();
    const pair = aggregateSales(cases.pairSales, RANGE.start, RANGE.end, {
      daily: true,
    });
    const rank = aggregateSales(cases.rankSales, RANGE.start, RANGE.end, {
      daily: true,
    });
    const inter = aggregateSales(
      cases.interleavedSales,
      RANGE.start,
      RANGE.end,
      { daily: false },
    );

    // 订单1：id2(利润500)精确配 id11，id3(999)兜底配 id10，保留 id12(1000)+id13(1000)+id15(2000)=4000
    // 订单2：id20 配 id21（前缀兼容），保留 id22(1200)；预付款/续费抵扣排除
    expect(pair.revenue.toDbCents()).toBe(5200);
    expect(pair.orderCount).toBe(2);

    const rankNames = Array.from(rank.rankMap.values()).map((p) => p.name);
    const excludedNames = [
      '分手大师（团购券）',
      '无分类券面（团购券）',
      '三人畅玩（团购套餐）',
      '空间费用（按小时）',
      '空间费用 2小时',
    ];
    for (const excluded of excludedNames) {
      expect(rankNames).not.toContain(excluded);
    }
    expect(rankNames).toEqual(
      expect.arrayContaining([
        '周末特惠（团购券）',
        '四人畅玩（团购套餐）',
        'A房台位费（固定）',
        'B房台位费（固定）',
      ]),
    );
    expect(rank.rankMap.get('10')?.price.toDbCents()).toBe(1800);
    expect(rank.rankMap.get('10')?.image).toBe('https://img/latte.jpg');
    expect(rank.rankMap.get('11')?.image).toBe('https://img/amer.jpg');
    expect(rank.rankMap.get('10')?.totalRevenue.toDbCents()).toBe(3800);

    // 交错场景：O201(51/54) 与 O202(52/56) 各自配对排除，O202 的 53(3333) 首入榜 + O203 的 55(4444) + 57(500)
    expect(inter.rankMap.get('50')?.price.toDbCents()).toBe(3333);
    expect(inter.revenue.toDbCents()).toBe(3333 + 4444 + 500);
    expect(inter.orderCount).toBe(3);
  });

  it('窗口级订单去重：配对全抵消单不计笔数，同毫秒多订单跨页只计一次，窗口去重和等于全局去重', async () => {
    const base = Date.UTC(2026, 4, 12, 5, 0, 0);
    const unsorted = fromSpecs([
      // O11 与 O12 同一毫秒且跨页交错：O11 正/抵扣成对全排除（不计入 orderCount），O12 两正向（计 1 单）
      [6, 11, base, '商品A · 自助下单抵扣', 1000, 300],
      [2, 12, base, '柠檬茶', 1000, 400],
      [3, 12, base, '美式', 1200, 500],
      [1, 11, base, '商品A', 1000, 300],
      // 下一毫秒窗口：O13 正向（计 1 单）、O14 纯预付款抵扣（不计）
      [4, 13, base + 1, '柠檬茶', 1500, 600],
      [5, 14, base + 1, '预付款', -5000, -5000],
    ]);
    // 按 DB (order.date, id) 排序，遵守同一 orderId 只有一个 order.date 的表约束
    const rows = [...unsorted].sort(
      (a, b) => a.order.date.getTime() - b.order.date.getTime() || a.id - b.id,
    );
    for (const pageSize of [1, 2, 3, 5, 13]) {
      const stream = await streamAggregateSales(
        makePageFetcher(rows, pageSize),
        RANGE,
        pageSize,
        { daily: true },
      );
      expect(serializeSales(stream)).toEqual(
        serializeSales(aggregateSales(rows, RANGE.start, RANGE.end)),
      );
      expect(stream.orderCount).toBe(2);
    }
  });

  it('分页边界：空数组、满页空页收尾、末单跨页、超大单跨 25 页、区间外成本过滤', async () => {
    const base = Date.UTC(2026, 4, 12, 3, 0, 0);
    const mkRows = (n: number, oid: number) =>
      fromSpecs(
        Array.from(
          { length: n },
          (_, i) => [i + 1, oid, base, `品${i % 3}`, 1000, 400] as RowSpec,
        ),
      );

    for (const pageSize of [1, 2, 3, 7]) {
      const empty = await streamAggregateSales(
        makePageFetcher([], pageSize),
        RANGE,
        pageSize,
        { daily: true },
      );
      expect(serializeSales(empty)).toEqual(
        serializeSales(aggregateSales([], RANGE.start, RANGE.end)),
      );
      expect(empty.orderCount).toBe(0);

      const onePageRows = mkRows(pageSize, 900); // 最后一单恰好占满末页并跨到下一次空页
      const flushed = await streamAggregateSales(
        makePageFetcher(onePageRows, pageSize),
        RANGE,
        pageSize,
        { daily: true },
      );
      expect(flushed.revenue.toDbCents()).toBe(1000 * pageSize);
      expect(serializeSales(flushed)).toEqual(
        serializeSales(aggregateSales(onePageRows, RANGE.start, RANGE.end)),
      );
    }

    const giant = mkRows(25, 901); // 单订单 25 行跨 25 页（pageSize=1）不提前拆单
    const giantRes = await streamAggregateSales(
      makePageFetcher(giant, 1),
      RANGE,
      1,
      { daily: false },
    );
    expect(giantRes.revenue.toDbCents()).toBeGreaterThan(0);

    const costs = [
      costRow(1, RANGE.start - 1, 'rent', 500),
      costRow(2, RANGE.start, 'rent', 800),
      costRow(3, RANGE.end, 'rent', 300),
      costRow(4, RANGE.end + 1, 'rent', 900),
    ];
    for (const daily of [true, false]) {
      const c = await streamAggregateCosts(
        makePageFetcher(costs, 2),
        RANGE,
        2,
        { daily, category: daily },
      );
      expect(serializeCosts(c)).toEqual(
        serializeCosts(
          aggregateCosts(costs, RANGE.start, RANGE.end, {
            daily,
            category: daily,
          }),
        ),
      );
      expect(c.totalCost.toDbCents()).toBe(1100);
    }
  });
});
