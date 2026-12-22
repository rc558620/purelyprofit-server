import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { mapSpaceReceiptOrder } from './space-print-receipt.mapper';
import type { SpaceReceiptSaleOrder } from './space-print-receipt.mapper';
import type { SpacePrintOrder } from './space-print-receipt.shared';

/**
 * 最近结账的空间订单（补打入口数据源）。
 * 必须由后端查询而不是只靠浏览器本地留存：自动结账（后端定时任务）
 * 与其他收银终端结的账，单个浏览器的 localStorage 永远看不到。
 */
export interface SpaceRecentSettledOrder {
  saleOrderId: number;
  /** 空间名称（如 A02（小包）），仅作展示。 */
  spaceName: string;
  /** 结账时间（ISO 8601），前端负责转展示时区与排序。 */
  settledAt: string;
}

/** 最近结账列表默认返回条数：补打入口只展示最近几条，无需翻页。 */
export const RECENT_SETTLED_ORDER_DEFAULT_LIMIT = 10;

/**
 * 空间消费小票打印数据服务：按结账生成的销售订单查询并归一为打印所需结构，
 * 供飞鹅云打印通道与 USB 打印通道共用（金额一律以后端落库为准）。
 * 票面口径（分栏判定、金额聚合、格式化）见 space-print-receipt.shared / .mapper。
 */
@Injectable()
export class SpacePrintDataService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * 查询门店最近结账的空间订单（按会话结账时间倒序）。
   *
   * 走 space_sessions 的 [storeId, status, endTime desc, id desc] 索引，
   * 只回表取展示所需的三列；已结账会话必然带 saleOrderId，
   * 但历史数据可能存在缺失，这里仍然过滤掉空值避免前端拿到脏 ID。
   */
  async listRecentSettledOrders(
    storeId: number,
    limit: number = RECENT_SETTLED_ORDER_DEFAULT_LIMIT,
  ): Promise<SpaceRecentSettledOrder[]> {
    const sessions = await this.prisma.spaceSession.findMany({
      where: { storeId, status: 'settled', saleOrderId: { not: null } },
      orderBy: [{ endTime: 'desc' }, { id: 'desc' }],
      take: limit,
      select: {
        saleOrderId: true,
        endTime: true,
        space: { select: { name: true } },
      },
    });
    return sessions.flatMap((session) => {
      const { saleOrderId, endTime } = session;
      if (!saleOrderId || !endTime) return [];
      return [
        {
          saleOrderId,
          spaceName: session.space.name,
          settledAt: endTime.toISOString(),
        },
      ];
    });
  }

  /**
   * 查询销售订单并归一为空间小票打印结构（含空间信息与抵扣明细）。
   * 结账打印、销售记录补打与 cloud/usb/browser 三个通道共用这一份数据。
   */
  async loadOrder(
    storeId: number,
    saleOrderId: number,
  ): Promise<SpacePrintOrder> {
    const saleOrder = await this.findSaleOrder(storeId, saleOrderId);
    if (!saleOrder) throw new NotFoundException('销售订单不存在');
    if (!saleOrder.spaceSession) {
      throw new NotFoundException(
        '该销售订单不是空间结账订单，无法打印空间小票',
      );
    }
    return mapSpaceReceiptOrder(saleOrder);
  }

  /**
   * 销售记录补打专用读取：在 loadOrder 之上再校验来源，绝不信任列表标记。
   *
   * - 必须真实关联同门店的空间会话：跨店 / 不存在 / 手工单 / 扫码点餐单一律 404，
   *   不泄露订单是否存在，也不会进入任何设备下发。
   * - 会话必须已结账、订单必须未退款，否则 400。
   */
  async loadSalesReceiptOrder(
    storeId: number,
    saleOrderId: number,
  ): Promise<SpacePrintOrder> {
    const saleOrder = await this.findSaleOrder(storeId, saleOrderId);
    if (!saleOrder) throw new NotFoundException('销售订单不存在');
    const session = saleOrder.spaceSession;
    if (!session) {
      throw new NotFoundException(
        '该销售订单不是空间结账订单，无法打印空间小票',
      );
    }
    if (session.storeId !== saleOrder.storeId) {
      // 会话挂在别家门店：按不存在处理，避免泄露订单归属
      throw new NotFoundException('销售订单不存在');
    }
    if (session.status !== 'settled') {
      throw new BadRequestException('该订单所在空间尚未结账，无法打印小票');
    }
    if (saleOrder.refund) {
      throw new BadRequestException('该订单已退款，无法打印小票');
    }
    return mapSpaceReceiptOrder(saleOrder);
  }

  /** 按当前门店查单，连带门店名、退款状态与空间会话明细（单次查询）。 */
  private findSaleOrder(
    storeId: number,
    saleOrderId: number,
  ): Promise<SpaceReceiptSaleOrder | null> {
    return this.prisma.saleOrder.findFirst({
      where: { id: saleOrderId, storeId },
      include: {
        store: { select: { name: true } },
        refund: { select: { refundedAt: true } },
        spaceSession: {
          include: {
            space: {
              select: {
                name: true,
                type: { select: { name: true } },
              },
            },
            sessionItems: {
              select: {
                productId: true,
                productName: true,
                salePrice: true,
                quantity: true,
                specNames: true,
                sourceType: true,
                sourceChannel: true,
              },
              orderBy: { sortOrder: 'asc' },
            },
            packageItems: {
              select: {
                id: true,
                kind: true,
                productNameSnapshot: true,
                unitSnapshot: true,
                specsSnapshot: true,
                totalQuantity: true,
                sortOrder: true,
              },
              orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
            },
          },
        },
      },
    });
  }
}
