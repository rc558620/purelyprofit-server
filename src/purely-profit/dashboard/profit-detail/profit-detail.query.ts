import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../../../prisma/prisma.service';
import {
  SALES_ITEM_EXCLUDED_WHERE_SQL,
  SALES_ITEM_GOODS_COST_CENTS_SQL,
  SALES_ITEM_PROFIT_CENTS_SQL,
  SALES_ITEM_REVENUE_CENTS_SQL,
} from '../../commerce/sales-item-sql';
import {
  PROFIT_DETAIL_COST_RECORD_SELECT,
  PROFIT_DETAIL_SALE_ORDER_ITEM_SELECT,
  type CostAggregationResult,
  type CostRecordRow,
  type ProfitAccessibleRange,
  type ProfitDateRange,
  type ProfitPreviousTotals,
  type SaleOrderItemRow,
  type SalesAggregationResult,
} from './profit-detail.types';
import {
  streamAggregateCosts,
  streamAggregateSales,
  type ProfitStreamCursor,
} from './profit-detail.stream-accumulator';

/**
 * 游标翻页单页行数。当期明细按页流式消费聚合，页大小只决定 DB 往返次数与单页缓冲大小：
 * 从 5000 提到 10000 可让大店 / 年维度的 DB 往返减半，且不改变行序与聚合口径。
 * 不再放大是为了避免单页查询逼近 statement_timeout（默认 10s）与单次结果集过大。
 */
export const PROFIT_DETAIL_PAGE_SIZE = 10_000;

/**
 * @deprecated 生产聚合已改走 fetchAndAggregateProfitSnapshot（流式逐页消费）；
 * 保留本类型与 fetchProfitRows 仅供既有单测及全量对拍使用。
 */
export interface ProfitRowsSnapshot {
  saleRows: SaleOrderItemRow[];
  costRows: CostRecordRow[];
  previousTotals: ProfitPreviousTotals;
}

interface ProfitPreviousTotalsRow {
  revenue: Prisma.Decimal | null;
  profit: Prisma.Decimal | null;
  goods_cost: Prisma.Decimal | null;
  order_count: bigint;
  total_cost: Prisma.Decimal | null;
}

const EMPTY_PROFIT_PREVIOUS_TOTALS: ProfitPreviousTotals = {
  revenueCents: 0,
  profitCents: 0,
  goodsCostCents: 0,
  orderCount: 0,
  totalCostCents: 0,
};

/**
 * 有效销售单口径：已退款订单不计入利润。
 *
 * 退款只写 sale_order_refunds、不改 sale_order_items（见 sales-record-refund.service），
 * 因此不额外过滤 refund 关系时，退款单的收入 / 利润 / 订单数 / 商品排行会全部照算，
 * 与销售记录页（已归零并排除笔数）对不上。这里与销售记录共用同一「有效单」定义。
 */
export function buildSaleOrderItemQuery(
  storeId: number,
  range: ProfitDateRange,
): Pick<Prisma.SaleOrderItemFindManyArgs, 'where' | 'orderBy'> {
  return {
    where: {
      storeId,
      order: {
        date: {
          gte: new Date(range.start),
          lte: new Date(range.end),
        },
        refund: { is: null },
      },
    },
    orderBy: [{ order: { date: 'asc' } }, { id: 'asc' }],
  };
}

/**
 * 利润口径只统计经营费用，排除系统进货生成的采购成本记录。
 *
 * purchases 落单时会把采购金额同步成 sourceType='purchase' 的 cost_records；
 * 而销售行的 profit 已是「售价 − 成本价」，已售商品的成本在毛利里扣过一次。
 * 若再把采购记录整体当费用扣减，会同时把「已售商品成本」扣两遍、并把
 * 「未售库存」提前计入当期损益。库存性采购支出与已售商品成本的区分由
 * 商品成本（goodsCost）承担，手工录入的成本记录（含手工记的进货）仍按经营费用处理。
 */
export function buildCostRecordQuery(
  storeId: number,
  range: ProfitDateRange,
): Pick<Prisma.CostRecordFindManyArgs, 'where' | 'orderBy'> {
  return {
    where: {
      storeId,
      sourceType: { not: 'purchase' },
      date: {
        gte: new Date(range.start),
        lte: new Date(range.end),
      },
    },
    orderBy: [{ date: 'asc' }, { id: 'asc' }],
  };
}

/**
 * 上一周期只用于环比，仅需要 5 个标量，因此不再把上一周期明细拉进内存。
 *
 * SQL 口径与 JS 聚合严格对齐：
 * - 抵扣行排除列表与 isDeductionItem 的 productName 回退分支一致（5 个名称）；
 * - goodsCost = Σ(售价 − 利润) × 数量，对应逐行 itemRevenue.subtract(itemProfit) 累加；
 * - orderCount 为区间内独立订单数，对应 seenOrderIds.size；
 * - 券面消费行不排除（金额侧计入），与 aggregateSales 一致；
 * - 已退款订单（存在 sale_order_refunds 行）整体排除，与 buildSaleOrderItemQuery 一致；
 * - 成本只统计经营费用，排除 sourceType='purchase' 的采购成本，与 buildCostRecordQuery 一致。
 */
async function fetchProfitPreviousTotals(
  prisma: PrismaService,
  storeId: number,
  previousRange: ProfitDateRange | null,
): Promise<ProfitPreviousTotals> {
  if (previousRange === null) {
    return EMPTY_PROFIT_PREVIOUS_TOTALS;
  }

  const start = new Date(previousRange.start);
  const end = new Date(previousRange.end);
  const rows = await prisma.$queryRaw<ProfitPreviousTotalsRow[]>`
    SELECT
      sales.revenue,
      sales.profit,
      sales.goods_cost,
      sales.order_count,
      costs.total_cost
    FROM (
      SELECT
        COALESCE(SUM(${SALES_ITEM_REVENUE_CENTS_SQL}), 0) AS revenue,
        COALESCE(SUM(${SALES_ITEM_PROFIT_CENTS_SQL}), 0) AS profit,
        COALESCE(SUM(${SALES_ITEM_GOODS_COST_CENTS_SQL}), 0) AS goods_cost,
        COUNT(DISTINCT so.id) AS order_count
      FROM sale_order_items soi
      INNER JOIN sale_orders so ON so.id = soi.order_id
      LEFT JOIN sale_order_refunds sor ON sor.sale_order_id = so.id
      WHERE soi.store_id = ${storeId}
        AND so.date >= ${start}
        AND so.date <= ${end}
        AND sor.id IS NULL
        AND ${SALES_ITEM_EXCLUDED_WHERE_SQL}
    ) sales
    CROSS JOIN (
      SELECT COALESCE(SUM(cr.amount), 0) AS total_cost
      FROM cost_records cr
      WHERE cr.store_id = ${storeId}
        AND cr.source_type <> 'purchase'
        AND cr.date >= ${start}
        AND cr.date <= ${end}
    ) costs
  `;

  const row = rows[0];
  return {
    revenueCents: Number(row?.revenue ?? 0),
    profitCents: Number(row?.profit ?? 0),
    goodsCostCents: Number(row?.goods_cost ?? 0),
    orderCount: Number(row?.order_count ?? 0),
    totalCostCents: Number(row?.total_cost ?? 0),
  };
}

export interface ProfitStreamFetchOptions {
  /** 是否收集日趋势与成本分类/日成本（报表中心传 false，但商品排行始终收集） */
  daily: boolean;
  /** 单页行数，默认 PROFIT_DETAIL_PAGE_SIZE */
  pageSize?: number;
}

export interface ProfitStreamSnapshot {
  currentSales: SalesAggregationResult;
  currentCosts: CostAggregationResult;
  previousTotals: ProfitPreviousTotals;
}

/**
 * 流式拉取并直接聚合当期销售行与成本行（游标逐页消费，不累积全量明细数组）；
 * 上一周期仍走单条 SQL 标量聚合，三路并发，返回结构与 buildProfitSnapshot 下游完全兼容。
 */
export async function fetchAndAggregateProfitSnapshot(
  prisma: PrismaService,
  storeId: number,
  currentRange: ProfitAccessibleRange,
  previousRange: ProfitAccessibleRange | null,
  options: ProfitStreamFetchOptions,
): Promise<ProfitStreamSnapshot> {
  const pageSize = options.pageSize ?? PROFIT_DETAIL_PAGE_SIZE;
  const { where: saleWhere, orderBy: saleOrderBy } = buildSaleOrderItemQuery(
    storeId,
    currentRange,
  );
  const { where: costWhere, orderBy: costOrderBy } = buildCostRecordQuery(
    storeId,
    currentRange,
  );

  const fetchSalePage = async (
    cursor: ProfitStreamCursor | null,
  ): Promise<SaleOrderItemRow[]> =>
    prisma.saleOrderItem.findMany({
      where: { ...saleWhere, ...buildSaleOrderItemCursorWhere(cursor) },
      orderBy: saleOrderBy,
      select: PROFIT_DETAIL_SALE_ORDER_ITEM_SELECT,
      take: pageSize,
    });

  const fetchCostPage = async (
    cursor: ProfitStreamCursor | null,
  ): Promise<CostRecordRow[]> =>
    prisma.costRecord.findMany({
      where: { ...costWhere, ...buildCostRecordCursorWhere(cursor) },
      orderBy: costOrderBy,
      select: PROFIT_DETAIL_COST_RECORD_SELECT,
      take: pageSize,
    });

  const [currentSales, currentCosts, previousTotals] = await Promise.all([
    streamAggregateSales(fetchSalePage, currentRange, pageSize, {
      daily: options.daily,
    }),
    streamAggregateCosts(fetchCostPage, currentRange, pageSize, {
      daily: options.daily,
      category: options.daily,
    }),
    fetchProfitPreviousTotals(prisma, storeId, previousRange),
  ]);

  return { currentSales, currentCosts, previousTotals };
}

/**
 * @deprecated 生产代码（ProfitDetailService.buildProfitSnapshot）已改走
 * fetchAndAggregateProfitSnapshot；本函数保留导出仅供既有 spec、real-db 对账 e2e
 * 与「全量数组聚合 oracle」对拍测试使用，避免把全量明细重新引入生产内存链路。
 * 只拉取当期明细；上一周期为一条 SQL 标量聚合，三路并发。
 */
export async function fetchProfitRows(
  prisma: PrismaService,
  storeId: number,
  currentRange: ProfitAccessibleRange,
  previousRange: ProfitAccessibleRange | null,
  pageSize = PROFIT_DETAIL_PAGE_SIZE,
): Promise<ProfitRowsSnapshot> {
  const [saleRows, costRows, previousTotals] = await Promise.all([
    fetchAllSaleOrderItems(prisma, storeId, currentRange, pageSize),
    fetchAllCostRecords(prisma, storeId, currentRange, pageSize),
    fetchProfitPreviousTotals(prisma, storeId, previousRange),
  ]);

  return { saleRows, costRows, previousTotals };
}

/** 翻页游标：取上一页末行的排序键，与各自 orderBy 严格对齐 */
interface RowCursor {
  date: Date;
  id: number;
}

function buildSaleOrderItemCursorWhere(
  cursor: RowCursor | null,
): Prisma.SaleOrderItemWhereInput {
  if (!cursor) {
    return {};
  }

  return {
    OR: [
      { order: { date: { gt: cursor.date } } },
      { order: { date: cursor.date }, id: { gt: cursor.id } },
    ],
  };
}

function buildCostRecordCursorWhere(
  cursor: RowCursor | null,
): Prisma.CostRecordWhereInput {
  if (!cursor) {
    return {};
  }

  return {
    OR: [
      { date: { gt: cursor.date } },
      { date: cursor.date, id: { gt: cursor.id } },
    ],
  };
}

/**
 * 分页拉取全部销售订单行。
 *
 * 此前单次 findMany 带 take 上限会静默截断，当查询窗口内订单行数超过上限时，
 * 近期（当期）数据被丢弃，导致利润统计口径错误。这里持续翻页直至取尽，
 * 保证后续聚合结果完整、正确。
 *
 * 翻页用（订单日期, id）游标而非 skip：skip 越往后 PG 需要重扫并丢弃的行越多，
 * n 行按 pageSize 翻页的累计扫描量是 O(n² / pageSize)（年维度大店可达千万行级）；
 * 游标让每页都从索引上的固定位置续读，累计扫描量降为 O(n)。行序与 skip 完全一致，
 * 因此 rankMap 依赖的「首行价格快照」语义不受影响。
 */
async function fetchAllSaleOrderItems(
  prisma: PrismaService,
  storeId: number,
  range: ProfitDateRange,
  pageSize: number,
): Promise<SaleOrderItemRow[]> {
  const { where: baseWhere, orderBy } = buildSaleOrderItemQuery(storeId, range);
  const rows: SaleOrderItemRow[] = [];
  let cursor: RowCursor | null = null;
  let hasMore = true;

  while (hasMore) {
    // 显式标注：游标 where 展开后 Prisma 无法自推断 payload，会退化成 any
    const page: SaleOrderItemRow[] = await prisma.saleOrderItem.findMany({
      where: {
        ...baseWhere,
        ...buildSaleOrderItemCursorWhere(cursor),
      },
      orderBy,
      select: PROFIT_DETAIL_SALE_ORDER_ITEM_SELECT,
      take: pageSize,
    });
    rows.push(...page);
    if (page.length < pageSize) {
      hasMore = false;
      break;
    }
    const last = page[page.length - 1];
    cursor = { date: last.order.date, id: last.id };
  }

  return rows;
}

/** 同 fetchAllSaleOrderItems，费用行按（date, id）游标翻页 */
async function fetchAllCostRecords(
  prisma: PrismaService,
  storeId: number,
  range: ProfitDateRange,
  pageSize: number,
): Promise<CostRecordRow[]> {
  const { where: baseWhere, orderBy } = buildCostRecordQuery(storeId, range);
  const rows: CostRecordRow[] = [];
  let cursor: RowCursor | null = null;
  let hasMore = true;

  while (hasMore) {
    const page: CostRecordRow[] = await prisma.costRecord.findMany({
      where: {
        ...baseWhere,
        ...buildCostRecordCursorWhere(cursor),
      },
      orderBy,
      select: PROFIT_DETAIL_COST_RECORD_SELECT,
      take: pageSize,
    });
    rows.push(...page);
    if (page.length < pageSize) {
      hasMore = false;
      break;
    }
    const last = page[page.length - 1];
    cursor = { date: last.date, id: last.id };
  }

  return rows;
}
