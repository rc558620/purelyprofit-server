// 销售报表 CSV 导出：表头、订单明细行渲染、统计汇总前缀行与流式写出。
import type { ServerResponse } from 'node:http';
import { Money } from '../../../shared/money.utils';
import { formatShanghaiDateTime } from '../../../shared/shanghai-time.utils';
import {
  safeStreamCsvExport,
  setCsvDownloadHeaders,
  toCsvLine,
  writeCsvChunk,
} from '../../../shared/stream-export.utils';
import { toOptionalText, toTimestampMs } from '../../commerce/commerce.utils';
import {
  buildGrouponLabel,
  resolveGrouponPlatformZh,
} from '../handover/handover.constants';
import type { SalesReportQueryDto } from './dto/sales-record.dto';
import {
  isSelfOrderDeductionRow,
  listVisibleSaleOrderItems,
} from './sales-record-item-aggregation';
import {
  resolveOperatorDisplayName,
  resolveReportProductName,
} from './sales-record-display-name.utils';
import {
  resolveSalesRecordAmountsFromOrder,
  type SalesRecordOrderAmounts,
} from './sales-record.domain';
import { buildSalesRecordPaymentLabels } from './sales-record-payment-labels.shared';
import type { SalesCsvOrder } from './sales-record-export.query';
import type { SalesReportOrder } from './sales-record-report.query';

const CSV_FILENAME = '销售记录.csv';

const CSV_HEADERS = [
  '订单号',
  '商品（规格）',
  '数量(件)',
  '营业额(元)',
  '利润(元)',
  '支付方式',
  '团购平台',
  '券码',
  '操作员',
  '时间',
  '备注',
  '退款状态',
  '退款时间',
];

const PAYMENT_METHOD_LABELS: Record<string, string> = {
  cash: '现金',
  wechat: '微信',
  alipay: '支付宝',
  card: '刷卡',
  groupon_voucher: '团购券',
  balance: '余额',
  platform: '平台结算',
  other: '其他',
};

/** 订单 id → 与 `order.items` 原始索引对齐的规格名列表。 */
export type SalesReportSpecsRowsMap = Map<number, string[][]>;

function formatCsvTimestamp(ms: number): string {
  return formatShanghaiDateTime(ms);
}

function resolvePaymentLabel(paymentMethod: string): string {
  return PAYMENT_METHOD_LABELS[paymentMethod] ?? paymentMethod;
}

/**
 * 金额口径与列表 / 报表完全一致：
 * 商品行 + 抵扣行相互冲减，台位费计入金额，团购券订单按券面 + 超时 + 点单计收。
 * 统一走 resolveSalesRecordAmountsFromOrder，避免导出与页面口径漂移。
 */
function resolveOrderAmounts(order: SalesReportOrder) {
  return resolveSalesRecordAmountsFromOrder(order);
}

/**
 * @param specsRows 与 `order.items` **原始索引**一一对应的规格名列表（来自 resolveSpecsRowsMap）；
 *                  缺省表示该订单无规格可展示。
 * @param precomputedAmounts 已算出的订单级金额；传入后汇总与明细复用同一份计算结果。
 */
export function buildCsvRowFromOrder(
  order: SalesCsvOrder,
  specsRows?: string[][],
  precomputedAmounts?: SalesRecordOrderAmounts,
): string[] {
  const amounts = precomputedAmounts ?? resolveOrderAmounts(order);

  // 商品名称列：自助下单已在线支付的商品由「XX · 自助下单抵扣」抵扣行承载（原商品行排除）；
  // 规格按 **order.items 原始索引**取值（行过滤后再取下标会错位），
  // 输出格式与餐饮 CSV 一致：商品名×数量（规格1、规格2）
  const itemNames = listVisibleSaleOrderItems(order)
    .map(({ item, index }) => {
      const specs = specsRows?.[index] ?? [];
      const specSuffix = specs.length > 0 ? `（${specs.join('、')}）` : '';
      // 抵扣行保留完整名（「XX · 自助下单抵扣」），不做报表名改写
      const name = isSelfOrderDeductionRow(item.productName)
        ? item.productName
        : resolveReportProductName(order, item);
      return `${name}×${item.quantity}${specSuffix}`;
    })
    .join('；');

  // 与列表 / 打印同口径：自动结账兜底「空间自动结账」，真无档案时留短横线
  const operatorName = resolveOperatorDisplayName(order) ?? '-';

  const note = toOptionalText(order.note) ?? '-';

  // 支付方式列与销售记录卡片头同口径：按实际收款来源拼接（多来源用「、」分隔），
  // 避免团购套餐 + 现场尾款订单只显示单个结账渠道（如「微信」）
  const eventLabels = buildSalesRecordPaymentLabels({
    order,
    payableAmount: amounts.payableAmount,
    grouponVoucherBreakdown: amounts.grouponVoucherBreakdown,
  });
  const effectivePaymentMethod =
    order.customerPaymentMethod === 'groupon_voucher'
      ? 'groupon_voucher'
      : order.paymentMethod;
  const fallbackPaymentLabel =
    effectivePaymentMethod === 'groupon_voucher'
      ? buildGrouponLabel(order.grouponPlatform ?? order.voucherPlatform)
      : resolvePaymentLabel(effectivePaymentMethod);
  const paymentLabel =
    eventLabels.length > 0 ? eventLabels.join('、') : fallbackPaymentLabel;
  // 团购平台列：拼音/英文标识映射为中文平台名（如 chunlibao → 纯利宝）
  const grouponPlatform = toOptionalText(order.grouponPlatform)
    ? resolveGrouponPlatformZh(order.grouponPlatform)
    : '-';
  const voucherCode = toOptionalText(order.voucherCode) ?? '-';

  return [
    order.orderNo,
    itemNames,
    // \t 前缀强制 Excel/WPS 按文本处理，避免数字/日期类型因列宽不足显示 ####
    `\t${String(amounts.totalQuantity)}`,
    `\t${String(amounts.totalRevenue)}`,
    `\t${String(amounts.totalProfit)}`,
    paymentLabel,
    grouponPlatform,
    voucherCode,
    operatorName,
    `\t${formatCsvTimestamp(toTimestampMs(order.date))}`,
    note,
    order.refund ? '已退款' : '正常',
    order.refund
      ? `\t${formatCsvTimestamp(toTimestampMs(order.refund.refundedAt))}`
      : '-',
  ];
}

export function resolvePeriodLabel(query: SalesReportQueryDto): string {
  const period = query.period ?? 'today';
  const periodMap: Record<string, string> = {
    today: '今日',
    week: '本周',
    month: '本月',
    quarter: '本季',
    year: '今年',
    custom_month: query.customDate
      ? formatCsvTimestamp(query.customDate).slice(0, 10)
      : '自定义',
    custom_range:
      query.rangeStartDate && query.rangeEndDate
        ? `${formatCsvTimestamp(query.rangeStartDate).slice(0, 10)}–${formatCsvTimestamp(query.rangeEndDate).slice(0, 10)}`
        : '自定义范围',
  };
  return periodMap[period] ?? period;
}

/** 导出文件头部的统计汇总行所需数据（营业额/利润已跳过退款单）。 */
export interface SalesReportCsvSummary {
  totalRevenue: number;
  totalProfit: number;
  orderCount: number;
  avgOrderValue: number;
}

/** 空汇总：无数据 / 无权限 / 时间窗为空时的兜底。 */
export const EMPTY_SALES_REPORT_CSV_SUMMARY: SalesReportCsvSummary = {
  totalRevenue: 0,
  totalProfit: 0,
  orderCount: 0,
  avgOrderValue: 0,
};

/**
 * 按现有口径从订单列表累加汇总（退款单不计入金额与笔数）。
 *
 * 这是「经营汇总」的唯一产出函数：CSV 汇总行、报表 JSON 的 summary 都调用它，
 * 保证营业额 / 利润 / 笔数 / 客单价四个数在任何出口都同源。
 * 入参只依赖报表字段集，CSV 的精简查询与报表查询都能直接传入。
 */
/** 经营汇总增量累加器：报表 JSON、CSV 汇总行与流式导出共用同一份取整/累加口径。 */
export interface SalesReportCsvSummaryBuilder {
  addOrderAmounts(amounts: SalesRecordOrderAmounts): void;
  build(): SalesReportCsvSummary;
}

/** 元金额（来自 Money.toOutputYuan 的两位小数）还原为整数分；避免逐单 Decimal 转换 */
const yuanAmountToCents = (yuan: number): number => Math.round(yuan * 100);

export function createSalesReportCsvSummaryBuilder(): SalesReportCsvSummaryBuilder {
  let totalRevenueCents = 0;
  let totalProfitCents = 0;
  let orderCount = 0;

  return {
    addOrderAmounts(amounts: SalesRecordOrderAmounts): void {
      totalRevenueCents += yuanAmountToCents(amounts.totalRevenue);
      totalProfitCents += yuanAmountToCents(amounts.totalProfit);
      orderCount += 1;
    },
    build(): SalesReportCsvSummary {
      return {
        totalRevenue: totalRevenueCents / 100,
        totalProfit: totalProfitCents / 100,
        orderCount,
        avgOrderValue:
          orderCount > 0
            ? Money.fromDbCents(totalRevenueCents)
                .divide(orderCount)
                .toOutputYuan()
            : 0,
      };
    },
  };
}

export function accumulateSalesReportCsvSummary(
  orders: SalesReportOrder[],
  amountsByOrderId?: ReadonlyMap<number, SalesRecordOrderAmounts>,
): SalesReportCsvSummary {
  const builder = createSalesReportCsvSummaryBuilder();
  for (const order of orders) {
    if (order.refund) continue;
    // 报表 JSON / CSV 导出已算出订单级金额时直接复用，避免同一批订单重复展开可见行与券损计算
    const amounts =
      amountsByOrderId?.get(Number(order.id)) ?? resolveOrderAmounts(order);
    builder.addOrderAmounts(amounts);
  }
  return builder.build();
}

function buildSummaryPrefixRows(
  summary: SalesReportCsvSummary,
  periodLabel: string,
): unknown[][] {
  const exportTime = formatCsvTimestamp(Date.now());
  const { totalRevenue, totalProfit, orderCount, avgOrderValue } = summary;

  return [
    ['销售记录报表', '', '', `导出时间: ${exportTime}`],
    [],
    ['【统计汇总】'],
    ['筛选周期', '总营业额(元)', '总利润(元)', '订单笔数', '平均客单价(元)'],
    [
      periodLabel,
      String(totalRevenue),
      String(totalProfit),
      String(orderCount),
      String(avgOrderValue),
    ],
    [],
    ['【订单明细】'],
  ];
}

/** 按订单逐行渲染 CSV 明细行。 */
export function buildSalesReportCsvRows(
  orders: SalesCsvOrder[],
  specsRowsMap: SalesReportSpecsRowsMap = new Map(),
): string[][] {
  return orders.map((order) =>
    buildCsvRowFromOrder(order, specsRowsMap.get(order.id)),
  );
}

/** 一次性导出销售记录 CSV（小结果集路径）：统计汇总前缀 + 明细表头 + 明细行。 */
export function streamSalesReportCsv(
  reply: ServerResponse,
  orders: SalesCsvOrder[],
  query: SalesReportQueryDto,
  specsRowsMap?: SalesReportSpecsRowsMap,
): void {
  safeStreamCsvExport(
    reply,
    CSV_FILENAME,
    CSV_HEADERS,
    buildSalesReportCsvRows(orders, specsRowsMap),
    buildSummaryPrefixRows(
      accumulateSalesReportCsvSummary(orders),
      resolvePeriodLabel(query),
    ),
  );
}

/**
 * 分批导出第一步：写出响应头、统计汇总前缀与明细表头。
 *
 * 与 `streamSalesReportCsv` 分开，是为了让「汇总行在文件头部、金额却要由全部
 * 订单累加」这一约束下的大导出也能保持 O(批量) 内存：调用方先用游标分批
 * 扫一遍算出汇总，再回到这里开始写流，然后逐批 `writeSalesReportCsvRows`。
 */
export function startSalesReportCsv(
  reply: ServerResponse,
  summary: SalesReportCsvSummary,
  periodLabel: string,
): void {
  setCsvDownloadHeaders(reply, CSV_FILENAME);
  for (const row of buildSummaryPrefixRows(summary, periodLabel)) {
    reply.write(toCsvLine(row));
  }
  reply.write(toCsvLine(CSV_HEADERS));
}

/**
 * 分批导出第二步：追加一批明细行。
 *
 * ⚠️ 调用方必须在 finally 里 `reply.end()`：从 `startSalesReportCsv` 起
 * 响应头与汇总行已经写出，后续异常无法再回 JSON，只能关闭连接，
 * 客户端拿到截断的 CSV（总比挂起的 TCP 连接好）。
 */
export function writeSalesReportCsvRows(
  reply: ServerResponse,
  rows: string[][],
): void {
  for (const row of rows) {
    reply.write(toCsvLine(row));
  }
}

/** 将一批已渲染的 CSV 行序列化为单个文本块（行格式与逐行写出逐字节一致）。 */
export function serializeSalesReportCsvRows(rows: string[][]): string {
  return rows.map((row) => toCsvLine(row)).join('');
}

/**
 * 分批导出第二步（带背压）：整批渲染后一次性写入并等待 drain。
 * 单批内容仍受 SALES_REPORT_CSV_BATCH_SIZE 约束，常驻内存不随导出总量增长。
 */
export async function writeSalesReportCsvRowsAsync(
  reply: ServerResponse,
  rows: string[][],
): Promise<void> {
  if (rows.length === 0) return;
  await writeCsvChunk(reply, serializeSalesReportCsvRows(rows));
}
