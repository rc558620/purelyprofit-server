// CSV 导出专用查询：只读 CSV 行真正用到的字段（从 sales-record.query 拆出，
// 避免列表查询文件继续膨胀；两者 where / orderBy / 金额口径保持一致）。
import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../../../prisma/prisma.service';
import { SALES_RECORD_LIST_ORDER_BY } from './sales-record-list.cursor';
import { SALES_REPORT_ORDER_SELECT } from './sales-record-report.query';
import type { SalesPeriodRange } from './sales-record.utils';

/**
 * CSV 行真正读取的字段：报表字段集 + 展示列。
 *
 * 刻意不加载 `operatorStaff`（角色 / 子账号）：它只服务列表详情，
 * CSV 一行都不用，却会随订单数放大 join、序列化与传输成本
 * （大门店导出是万级订单）。
 * 收款来源相关字段（卡/余额抵扣、开台预付、续费记录）为「支付方式」列按实际
 * 收款构成拼接多来源标签所必需，与列表支付标签保持同一口径。
 */
const SALES_CSV_ORDER_SELECT = {
  ...SALES_REPORT_ORDER_SELECT,
  orderNo: true,
  note: true,
  operatorNameSnapshot: true,
  grouponPlatform: true,
  voucherPlatform: true,
  voucherCode: true,
  cardDeductAmount: true,
  balancePaidAmount: true,
  // 自动结账兜底展示「空间自动结账」+ 收款构成（预付 / 续费）所需会话字段
  spaceSession: {
    select: {
      ...SALES_REPORT_ORDER_SELECT.spaceSession.select,
      autoCheckout: true,
      prepaidAmount: true,
      prepaidPaymentMethod: true,
      prepaidCustomerPaymentMethod: true,
      sessionRenewRecords: {
        select: {
          amount: true,
          paymentMethod: true,
        },
        orderBy: { id: 'asc' },
      },
    },
  },
} satisfies Prisma.SaleOrderSelect;

/** CSV 导出使用的订单查询形态（报表字段集 + 展示列的结构超集） */
export type SalesCsvOrder = Prisma.SaleOrderGetPayload<{
  select: typeof SALES_CSV_ORDER_SELECT;
}>;

/**
 * 分批扫描导出用订单（keyset 分页）。
 *
 * `after` 是上一批最后一条的 `(date, id)`：直接下推
 * `date < after.date OR (date = after.date AND id < after.id)`，
 * 与 `(date desc, id desc)` 排序和 `(storeId, date desc, id desc)` 索引对齐；
 * 不依赖锚点行仍存在，可避免导出中途该订单被删除时漏掉后续分页。
 */
export async function querySaleOrdersForCsv(
  prisma: PrismaService,
  params: {
    storeId: number;
    range: SalesPeriodRange;
    take?: number;
    after?: { date: Date; id: number };
  },
): Promise<SalesCsvOrder[]> {
  const dateRange = {
    gte: new Date(params.range.start),
    lte: new Date(params.range.end),
  };
  const where: Prisma.SaleOrderWhereInput = params.after
    ? {
        storeId: params.storeId,
        AND: [
          { date: dateRange },
          {
            OR: [
              { date: { lt: params.after.date } },
              { date: params.after.date, id: { lt: params.after.id } },
            ],
          },
        ],
      }
    : { storeId: params.storeId, date: dateRange };
  return prisma.saleOrder.findMany({
    where,
    select: SALES_CSV_ORDER_SELECT,
    orderBy: SALES_RECORD_LIST_ORDER_BY,
    take: params.take,
  });
}
