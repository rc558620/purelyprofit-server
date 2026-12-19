import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  computeOrderDiscountAmountFen,
  fenToYuan,
  pointsDeductAmountFen,
} from '../../../purely-club/scan-ordering/club-scan-ordering-order.mapper';
import type { OrderDiscountItem } from '../../../purely-club/scan-ordering/club-scan-ordering-order.mapper';
import {
  extractVoucherDiscountItemsFromBreakdown,
  resolveManualEntryChannelLabel,
  resolveOrderDiscountItems,
} from './scan-ordering-order.mapper';

/** 普通扫码点餐/线下收款录入单的小票默认标题。 */
const DEFAULT_RECEIPT_TITLE = '扫码点餐订单';

/** 扫码点餐订单的打印归一结构（云打印与 USB 打印共用）。 */
export interface ScanOrderingPrintOrder {
  orderNo: string;
  /** 小票标题：录入单平台结算（团购/外卖）取选中渠道名，现金/微信/支付宝/刷卡保持「扫码点餐订单」。 */
  receiptTitle: string;
  /** 下单时间（Asia/Shanghai，格式 YYYY-MM-DD HH:mm，与前端预览一致）。 */
  createdAtLabel: string;
  pickupNumberLabel: string | null;
  tableName: string;
  remark: string | null;
  /** 商品原价合计（元，未扣任何优惠）。 */
  itemOriginalAmount: number;
  /** 规格加价合计（元）。 */
  specificationExtraAmount: number;
  /** 商品原价合计（元，两位小数文本）：商品原价 + 规格加价，用于小票「合计」行。 */
  originalAmount: string;
  /** 应付金额（元，两位小数文本）。 */
  payableAmount: string;
  /** 已优惠总额（元，后端按减法口径计算）。 */
  discountAmount: number;
  /** 积分抵扣金额（元，独立于优惠清单展示）。 */
  pointsDeductAmount: number;
  /** 优惠清单明细（后端从营销快照组装，负数为减免）。 */
  discountItems: OrderDiscountItem[];
  items: Array<{
    name: string;
    quantity: number;
    /** 单价（元，含规格加价）。 */
    unitPrice: number;
    /** 行小计（元，未扣商品级优惠）。 */
    lineTotalAmount: number;
    /** 行应付（元，已扣商品级优惠）。 */
    payableLineAmount: number;
    specs: Array<{ name: string }>;
  }>;
}

/**
 * 扫码点餐打印数据服务：查询订单并归一为打印所需结构，
 * 供飞鹅云打印通道与 USB 打印通道共用，避免重复查询逻辑。
 */
@Injectable()
export class ScanOrderingPrintDataService {
  constructor(private readonly prisma: PrismaService) {}

  /** 查询订单并归一为打印所需结构（含商品价格与优惠清单，金额均由后端计算）。 */
  async loadOrder(
    storeId: number,
    orderId: number,
  ): Promise<ScanOrderingPrintOrder> {
    const order = await this.prisma.scanOrders.findFirst({
      where: { id: orderId, storeId, deletedAt: null },
      include: {
        table: { select: { name: true } },
        items: { include: { specs: true }, orderBy: { id: 'asc' } },
      },
    });
    if (!order) throw new NotFoundException('扫码点餐订单不存在');
    const cents = (value: number): string => (value / 100).toFixed(2);
    const manualEntryMetadata =
      await this.resolvePrintManualEntryMetadata(order);
    const receiptTitle =
      resolveManualEntryChannelLabel(
        Boolean(order.manualEntry),
        manualEntryMetadata,
      ) ?? DEFAULT_RECEIPT_TITLE;
    const discountItems = resolveOrderDiscountItems({
      ...order,
      manualEntry: Boolean(order.manualEntry),
      manualEntryMetadata,
    });
    return {
      orderNo: order.orderNo,
      receiptTitle,
      createdAtLabel: this.formatOrderTime(order.createdAt),
      pickupNumberLabel: order.pickupNumber
        ? String(order.pickupNumber).padStart(3, '0')
        : null,
      tableName: order.table?.name ?? '-',
      remark: order.remark,
      itemOriginalAmount: fenToYuan(order.itemOriginalAmount),
      specificationExtraAmount: fenToYuan(order.specificationExtraAmount),
      originalAmount: cents(
        order.itemOriginalAmount + order.specificationExtraAmount,
      ),
      payableAmount: cents(order.payableAmount),
      discountAmount: fenToYuan(computeOrderDiscountAmountFen(order)),
      pointsDeductAmount: fenToYuan(
        pointsDeductAmountFen(order.marketingSnapshot),
      ),
      discountItems,
      items: order.items.map((item) => ({
        name: item.productNameSnapshot,
        quantity: item.quantity,
        unitPrice: fenToYuan(item.unitPriceAmount),
        lineTotalAmount: fenToYuan(item.lineTotalAmount),
        payableLineAmount: fenToYuan(item.payableLineAmount),
        specs: item.specs.map((spec) => ({
          name: spec.specOptionNameSnapshot,
        })),
      })),
    };
  }

  /**
   * 补全打印用录单元数据：历史纯利宝团购单未固化优惠拆解时，
   * 按绑定的购券订单回查 breakdownItems，保证会员等级折扣等优惠行在小票可展示。
   */
  private async resolvePrintManualEntryMetadata(order: {
    manualEntry?: boolean | null;
    manualEntryMetadata?: unknown;
  }): Promise<unknown> {
    const metadata = order.manualEntryMetadata;
    if (!order.manualEntry || !metadata || typeof metadata !== 'object') {
      return metadata;
    }
    const meta = metadata as Record<string, unknown>;
    if (Array.isArray(meta.voucherDiscountItems)) return metadata;
    const voucherOrderId = meta.voucherOrderId;
    if (
      typeof voucherOrderId !== 'number' ||
      !Number.isFinite(voucherOrderId)
    ) {
      return metadata;
    }
    const voucherOrder = await this.prisma.clubVoucherOrder.findUnique({
      where: { id: voucherOrderId },
      select: { breakdownItems: true },
    });
    if (!voucherOrder) return metadata;
    return {
      ...meta,
      voucherDiscountItems: extractVoucherDiscountItemsFromBreakdown(
        voucherOrder.breakdownItems,
      ),
    };
  }

  /** 格式化下单时间：Asia/Shanghai，YYYY-MM-DD HH:mm（与前端预览 formatScanOrderingDateTime 一致）。 */
  private formatOrderTime(createdAt: Date): string {
    const parts = new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(createdAt)
      .reduce<Record<string, string>>((result, part) => {
        result[part.type] = part.value;
        return result;
      }, {});
    return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
  }
}
