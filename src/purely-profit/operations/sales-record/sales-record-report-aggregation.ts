// 销售报表行聚合：按「营业日 + 商品」汇总数量与营业额（排除抵扣行）
import {
  isNonQuantitySalesRecordRow,
  TABLE_FEE_NAME_RE,
} from '../../commerce/commerce.utils';
import { Money } from '../../../shared/money.utils';
import {
  formatShanghaiDateKey,
  formatShanghaiDayLabel,
  getShanghaiDayStartMs,
} from '../../../shared/shanghai-time.utils';
import type { SalesDailyRowDto } from './dto/sales-record-response.dto';
import {
  isSelfOrderDeductionRow,
  listVisibleSaleOrderItems,
  type SalesRecordItemRow,
} from './sales-record-item-aggregation';
import { resolveReportProductName } from './sales-record-display-name.utils';
import type { SalesRecordOrderAmounts } from './sales-record.domain';
import type { SalesReportOrder } from './sales-record-report.query';

export interface SalesReportAggregationRow {
  id: string;
  dateLabel: string;
  /** 完整营业日期（上海时区 YYYY-MM-DD），用于跨年查询时避免前端猜年份 */
  businessDate: string;
  productName: string;
  quantity: number;
  revenue: number;
}

/** 可见行最小形态：列表接口传 `{ item }`，金额域复用返回的 `SalesRecordItemRow` 也可直接传入 */
type VisibleOrderItem = Pick<SalesRecordItemRow, 'item'>;

function formatReportMonthDay(timestamp: number): string {
  return formatShanghaiDayLabel(timestamp);
}

function getDayStart(timestamp: number): number {
  return getShanghaiDayStartMs(timestamp);
}

function buildReportRowId(
  dayStart: number,
  item: SalesReportOrder['items'][number],
  displayName: string,
): string {
  if (displayName !== item.productName) {
    return `${dayStart}-space_${displayName}`;
  }

  return `${dayStart}-${item.productId ?? `manual_${displayName}`}`;
}

/**
 * 团购券订单台位费行的金额折损系数（0 < scale ≤ 1）。
 *
 * 券只按它实际抵消的台位费计收（min(台位费, 券程, 券面)），多付的券面留在券余额、
 * 不计入本单。明细行必须与汇总（resolveSalesRecordAmounts）同口径，否则报表页会
 * 出现「商品明细营业额合计 > 总营业额」的自相矛盾。
 */
function resolveTableFeeRevenueScale(
  amounts: SalesRecordOrderAmounts | undefined,
  visibleItems: ReadonlyArray<VisibleOrderItem>,
): number {
  const breakdown = amounts?.grouponVoucherBreakdown;
  if (!breakdown) return 1;

  const rawTableFee = visibleItems.reduce(
    (sum, { item }) =>
      TABLE_FEE_NAME_RE.test(item.productName)
        ? sum.add(Money.fromDbCents(item.salePrice).multiply(item.quantity))
        : sum,
    Money.zero(),
  );
  if (!rawTableFee.isPositive()) return 1;

  const adjusted = Money.fromInputYuan(breakdown.voucherCoveredRevenue).add(
    Money.fromInputYuan(breakdown.overtimeRevenue),
  );
  return Math.min(1, adjusted.toDbCents() / rawTableFee.toDbCents());
}

/** 报表按天商品聚合累加器：支持订单逐笔喂入，便于报表/导出复用同一份可见行与金额 */
export interface SalesReportRowsAccumulator {
  addOrder(
    order: SalesReportOrder,
    amounts?: SalesRecordOrderAmounts,
    visibleItems?: ReadonlyArray<VisibleOrderItem>,
  ): void;
  build(): SalesDailyRowDto[];
}

interface AggregationEntry {
  row: SalesReportAggregationRow;
  dayStart: number;
  revenueCents: number;
}

export function createSalesReportRowsAccumulator(): SalesReportRowsAccumulator {
  const rows = new Map<string, AggregationEntry>();
  const dayMetaCache = new Map<
    number,
    { dateLabel: string; businessDate: string }
  >();

  const resolveDayMeta = (
    dayStart: number,
  ): { dateLabel: string; businessDate: string } => {
    const cached = dayMetaCache.get(dayStart);
    if (cached) return cached;
    const meta = {
      dateLabel: formatReportMonthDay(dayStart),
      businessDate: formatShanghaiDateKey(dayStart),
    };
    dayMetaCache.set(dayStart, meta);
    return meta;
  };

  const addOrder = (
    order: SalesReportOrder,
    amounts?: SalesRecordOrderAmounts,
    visibleItemsInput?: ReadonlyArray<VisibleOrderItem>,
  ): void => {
    // 已退款订单不计入（与汇总 / CSV 汇总 / 统计卡同口径）
    if (order.refund) return;
    const visibleItems = visibleItemsInput ?? listVisibleSaleOrderItems(order);
    const tableFeeScale = resolveTableFeeRevenueScale(amounts, visibleItems);
    const dayStart = getDayStart(order.date.getTime());
    const { dateLabel, businessDate } = resolveDayMeta(dayStart);

    // 与列表 / CSV 导出同口径：可见行已排除预付款/续费抵扣行，并把自助下单
    // 已支付的原商品行收敛到唯一抵扣行，避免同一笔消费重复计入件数与营业额。
    for (const { item } of visibleItems) {
      const isSelfDeduction = isSelfOrderDeductionRow(item.productName);
      // 抵扣行保留完整名（「XX · 自助下单抵扣」），与 CSV 导出保持一致
      const productName = isSelfDeduction
        ? item.productName
        : resolveReportProductName(order, item);
      const rowId = buildReportRowId(dayStart, item, productName);
      const isTableFeeRow = TABLE_FEE_NAME_RE.test(item.productName);
      // 自助下单抵扣行落库为正数（占位冲减行），报表明细统一按负向冲减展示；
      // 历史/测试数据若已是负数也按绝对值归一，避免出现 +抵扣 导致明细与汇总不一致
      const rawRevenue = (
        isSelfDeduction
          ? Money.fromDbCents(-Math.abs(Number(item.salePrice)))
          : Money.fromDbCents(item.salePrice)
      ).multiply(item.quantity);
      // 团购券订单：台位费行按「券实际抵扣 + 超时」计收，与汇总同口径；
      // 行内累计统一用整数分，构建结果时再转元，避免逐行 Decimal 转换
      const revenueCents =
        isTableFeeRow && tableFeeScale !== 1
          ? rawRevenue.multiply(tableFeeScale).toDbCents()
          : rawRevenue.toDbCents();
      // 抵扣行 / 台位费行不是真实销量，累加数量会虚高
      const countedQuantity = isNonQuantitySalesRecordRow(
        item.productName,
        item.categoryName,
      )
        ? 0
        : item.quantity;
      const existing = rows.get(rowId);
      if (existing) {
        existing.row.quantity += countedQuantity;
        existing.revenueCents += revenueCents;
        continue;
      }
      rows.set(rowId, {
        row: {
          id: rowId,
          dateLabel,
          businessDate,
          productName,
          quantity: countedQuantity,
          revenue: 0,
        },
        dayStart,
        revenueCents,
      });
    }
  };

  const build = (): SalesDailyRowDto[] =>
    Array.from(rows.values())
      .sort((left, right) => {
        // 主要排序：日期降序（保持当前日期排序）
        if (left.dayStart !== right.dayStart) {
          return right.dayStart - left.dayStart;
        }

        // 次要排序：数量降序（同日期内卖得最多的在最顶部）
        if (left.row.quantity !== right.row.quantity) {
          return right.row.quantity - left.row.quantity;
        }

        if (left.row.id === right.row.id) {
          return 0;
        }
        return left.row.id > right.row.id ? -1 : 1;
      })
      .map((entry) => {
        entry.row.revenue = entry.revenueCents / 100;
        return entry.row;
      });

  return { addOrder, build };
}

export function aggregateReportRows(
  orders: SalesReportOrder[],
  amountsByOrderId: Map<number, SalesRecordOrderAmounts> = new Map(),
): SalesDailyRowDto[] {
  const accumulator = createSalesReportRowsAccumulator();
  for (const order of orders) {
    accumulator.addOrder(order, amountsByOrderId.get(Number(order.id)));
  }
  return accumulator.build();
}
