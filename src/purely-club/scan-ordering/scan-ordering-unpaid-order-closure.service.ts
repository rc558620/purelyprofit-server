import { ConflictException, Injectable, Logger } from '@nestjs/common';
import {
  Prisma,
  ScanOrderPaymentAttemptStatus,
  ScanOrderStatus,
} from '@prisma/client';
import { PrismaService, TX_TIMEOUT_MEDIUM } from '../../prisma/prisma.service';
import { AlertService } from '../../shared/alert/alert.service';
import { ClubWechatTransactionService } from '../payments/club-wechat-transaction.service';
import { ClubWechatVerifyService } from '../payments/club-wechat-verify.service';
import {
  CLUB_SCAN_ORDERING_ERROR_CODE,
  clubScanOrderingError,
} from './club-scan-ordering.errors';
import { ClubScanOrderingPaymentService } from './club-scan-ordering-payment.service';
import { ScanOrderingRealtimeService } from './scan-ordering-realtime.service';
import {
  closeScanOrderWechatPrepay,
  filterWechatClosableOrderIds,
  type WechatBatchCloseTargetAttempt,
  type WechatCloseTargetOrder,
  type WechatPreCloseDeps,
} from './scan-ordering-wechat-close.helper';
import {
  aggregateStockRelease,
  applyStockRelease,
  type StockReleaseItem,
} from './scan-ordering-stock-release.helper';

export interface CloseUnpaidScanOrderInput {
  orderId: number;
  expectedVersion?: number;
  operatorType: string;
  operatorId?: number;
  reason: string;
}

/** 批量关单的入参：每条都带读取时的 version 做乐观锁前置条件 */
export interface CloseUnpaidScanOrderBatchItem {
  orderId: number;
  expectedVersion: number;
}

/** 批量关单的公共操作人 / 原因（同一批来自同一个触发源） */
export interface CloseUnpaidScanOrderBatchMeta {
  operatorType: string;
  operatorId?: number;
  reason: string;
}

/** 批量关单的订单行（SQL 返回） */
interface ClosedOrderRow {
  id: number;
  store_id: number;
  session_id: number | null;
}

/** 批量关单的订单项行（SQL 返回） */
interface BatchOrderItemRow {
  itemId: number;
  orderId: number;
  storeId: number;
  menuProductId: number;
  quantity: number;
  productId: number | null;
}

/** 批量关单的规格快照行（SQL 返回） */
interface BatchOrderSpecRow {
  itemId: number;
  specOptionId: number;
}

export interface ClosedUnpaidScanOrder {
  orderId: number;
  storeId: number;
  sessionId: number | null;
  status: 'cancelled';
  paymentStatus: 'unpaid';
  fulfillmentStatus: 'closed';
}

@Injectable()
export class ScanOrderingUnpaidOrderClosureService {
  private readonly logger = new Logger(
    ScanOrderingUnpaidOrderClosureService.name,
  );

  constructor(
    private readonly prisma: PrismaService,
    private readonly realtimeService: ScanOrderingRealtimeService,
    private readonly transactionService: ClubWechatTransactionService,
    private readonly wechatVerifyService: ClubWechatVerifyService,
    private readonly paymentService: ClubScanOrderingPaymentService,
    private readonly alertService: AlertService,
  ) {}

  /**
   * 单笔安全关单：先关微信全部候选预下单，再进短事务做条件更新与库存回补。
   * 微信侧已支付（ORDERPAID）→ 补落账并返回 null（绝不本地取消）；
   * 微信关单异常 → 告警后抛 409 提示重试，本地保持未支付与库存占用。
   */
  async close(
    input: CloseUnpaidScanOrderInput,
  ): Promise<ClosedUnpaidScanOrder | null> {
    const order = await this.prisma.scanOrders.findUnique({
      where: { id: input.orderId },
      select: { id: true, storeId: true, orderNo: true, payableAmount: true },
    });
    if (!order) return null;

    const attempts = await this.loadAttempts([order.id]);
    const preClose = await closeScanOrderWechatPrepay(
      this.wechatPreCloseDeps(),
      order,
      attempts.filter((attempt) => attempt.orderId === order.id),
    );
    if (preClose.kind === 'paid') return null;
    if (preClose.kind === 'failed') {
      throw new ConflictException(
        clubScanOrderingError(
          CLUB_SCAN_ORDERING_ERROR_CODE.STATUS_ORDER_STATE_CHANGED,
          '微信支付关单未完成，请稍后重试',
        ),
      );
    }

    // 与 closeBatch 同口径显式设超时：多表写不能依赖 Prisma 默认 5s 事务超时。
    const closed = await this.prisma.$transaction(
      (tx) => this.closeInTransaction(tx, input),
      { timeout: TX_TIMEOUT_MEDIUM },
    );
    if (closed) {
      this.realtimeService.publishOrderStatusChanged(closed);
    }
    return closed;
  }

  /**
   * 批量关闭未支付订单：先在事务外并发关闭各单微信候选预下单（单笔 paid / 异常
   * 只跳过该单并告警/补落账，不中断整批），再把微信侧确认不可支付的子集合并进
   * 一次集合事务完成条件更新与库存回补。
   */
  async closeBatch(
    items: CloseUnpaidScanOrderBatchItem[],
    meta: CloseUnpaidScanOrderBatchMeta,
  ): Promise<ClosedUnpaidScanOrder[]> {
    if (items.length === 0) return [];
    const eligibleItems = await this.filterWechatClosableItems(items);
    if (eligibleItems.length === 0) return [];

    const closed = await this.prisma.$transaction(
      async (tx) => this.closeBatchInTransaction(tx, eligibleItems, meta),
      { timeout: TX_TIMEOUT_MEDIUM },
    );
    for (const order of closed) {
      this.realtimeService.publishOrderStatusChanged(order);
    }
    return closed;
  }

  private wechatPreCloseDeps(): WechatPreCloseDeps {
    return {
      transactionService: this.transactionService,
      wechatVerifyService: this.wechatVerifyService,
      paymentService: this.paymentService,
      alertService: this.alertService,
      logger: this.logger,
    };
  }

  private async loadAttempts(
    orderIds: number[],
  ): Promise<WechatBatchCloseTargetAttempt[]> {
    if (orderIds.length === 0) return [];
    return this.prisma.scanOrderPaymentAttempt.findMany({
      where: { orderId: { in: orderIds } },
      select: {
        orderId: true,
        merchantPaymentNo: true,
        amount: true,
        paymentChannel: true,
      },
    });
  }

  private async filterWechatClosableItems(
    items: CloseUnpaidScanOrderBatchItem[],
  ): Promise<CloseUnpaidScanOrderBatchItem[]> {
    const orderIds = [...new Set(items.map((item) => item.orderId))];
    const orders: WechatCloseTargetOrder[] =
      await this.prisma.scanOrders.findMany({
        where: { id: { in: orderIds } },
        select: { id: true, storeId: true, orderNo: true, payableAmount: true },
      });
    const attempts = await this.loadAttempts(orders.map((order) => order.id));
    const eligibleIds = await filterWechatClosableOrderIds(
      this.wechatPreCloseDeps(),
      orders,
      attempts,
    );
    return items.filter((item) => eligibleIds.has(item.orderId));
  }

  private async closeBatchInTransaction(
    tx: Prisma.TransactionClient,
    items: CloseUnpaidScanOrderBatchItem[],
    meta: CloseUnpaidScanOrderBatchMeta,
  ): Promise<ClosedUnpaidScanOrder[]> {
    const valueRows = Prisma.join(
      items.map(
        (item) =>
          Prisma.sql`(${item.orderId}::int, ${item.expectedVersion}::int)`,
      ),
    );
    // version 前置条件保证与并发支付 / 商家手动接单互斥：
    // 被并发推进过的订单不会出现在 RETURNING 里，也就不会回补库存。
    const closedRows = await tx.$queryRaw<ClosedOrderRow[]>`
      UPDATE "scan_orders" AS o
      SET "status" = 'cancelled',
          "fulfillment_status" = 'closed',
          "cancelled_at" = NOW() AT TIME ZONE 'UTC',
          "cancel_reason" = ${meta.reason},
          "version" = o."version" + 1,
          "updated_at" = NOW() AT TIME ZONE 'UTC'
      FROM (VALUES ${valueRows}) AS v(id, expected_version)
      WHERE o."id" = v.id
        AND o."version" = v.expected_version
        AND o."status" = 'pending_payment'
        AND o."payment_status" = 'unpaid'
      RETURNING o."id", o."store_id", o."session_id"
    `;
    if (closedRows.length === 0) return [];

    const orderIds = closedRows.map((row) => row.id);
    const closed: ClosedUnpaidScanOrder[] = closedRows.map((row) => ({
      orderId: row.id,
      storeId: row.store_id,
      sessionId: row.session_id,
      status: ScanOrderStatus.cancelled,
      paymentStatus: 'unpaid',
      fulfillmentStatus: 'closed',
    }));

    await this.releaseStockForClosedOrders(tx, orderIds);

    await tx.scanOrderPaymentAttempt.updateMany({
      where: {
        orderId: { in: orderIds },
        status: {
          in: [
            ScanOrderPaymentAttemptStatus.created,
            ScanOrderPaymentAttemptStatus.paying,
          ],
        },
      },
      data: { status: ScanOrderPaymentAttemptStatus.closed },
    });
    await tx.scanOrderCouponUsage.updateMany({
      where: { orderId: { in: orderIds }, status: 'locked' },
      data: { status: 'released', releasedAt: new Date() },
    });
    await tx.scanOrderStatusHistory.createMany({
      data: closed.map((order) => ({
        orderId: order.orderId,
        storeId: order.storeId,
        fromStatus: ScanOrderStatus.pending_payment,
        toStatus: ScanOrderStatus.cancelled,
        operatorType: meta.operatorType,
        operatorId: meta.operatorId,
        reason: meta.reason,
      })),
    });

    return closed;
  }

  /**
   * 批量回补库存：按门店聚合后复用 `applyStockRelease`。
   *
   * 规格必须挂回所属订单项（用 itemId 关联），否则同一订单里不同数量、不同规格
   * 的两个订单项会共用一个数量，回补值就会错。
   */
  private async releaseStockForClosedOrders(
    tx: Prisma.TransactionClient,
    orderIds: number[],
  ): Promise<void> {
    const itemRows = await tx.$queryRaw<BatchOrderItemRow[]>`
      SELECT soi."id" AS "itemId",
             soi."order_id" AS "orderId",
             soi."store_id" AS "storeId",
             soi."menu_product_id" AS "menuProductId",
             soi."quantity" AS "quantity",
             mp."product_id" AS "productId"
      FROM "scan_order_items" AS soi
      LEFT JOIN "scan_ordering_menu_products" AS mp
        ON mp."id" = soi."menu_product_id"
      WHERE soi."order_id" IN (${Prisma.join(orderIds)})
    `;
    if (itemRows.length === 0) return;

    const specRows = await tx.$queryRaw<BatchOrderSpecRow[]>`
      SELECT sos."order_item_id" AS "itemId",
             sos."spec_option_id" AS "specOptionId"
      FROM "scan_order_item_specs" AS sos
      JOIN "scan_order_items" AS soi ON soi."id" = sos."order_item_id"
      WHERE soi."order_id" IN (${Prisma.join(orderIds)})
    `;

    const specIdsByItem = new Map<number, number[]>();
    for (const row of specRows) {
      const list = specIdsByItem.get(row.itemId);
      if (list) list.push(row.specOptionId);
      else specIdsByItem.set(row.itemId, [row.specOptionId]);
    }

    const itemsByStore = new Map<number, StockReleaseItem[]>();
    for (const row of itemRows) {
      const list = itemsByStore.get(row.storeId) ?? [];
      list.push({
        menuProductId: row.menuProductId,
        quantity: row.quantity,
        productId: row.productId,
        specOptionIds: specIdsByItem.get(row.itemId) ?? [],
      });
      itemsByStore.set(row.storeId, list);
    }

    for (const [storeId, items] of itemsByStore) {
      await applyStockRelease(tx, storeId, aggregateStockRelease(items));
    }
  }

  async closeInTransaction(
    tx: Prisma.TransactionClient,
    input: CloseUnpaidScanOrderInput,
  ): Promise<ClosedUnpaidScanOrder | null> {
    const order = await tx.scanOrders.findUnique({
      where: { id: input.orderId },
      select: { id: true, storeId: true, sessionId: true, version: true },
    });
    if (!order) return null;

    const updated = await tx.scanOrders.updateMany({
      where: {
        id: order.id,
        version: input.expectedVersion ?? order.version,
        status: ScanOrderStatus.pending_payment,
        paymentStatus: 'unpaid',
      },
      data: {
        status: ScanOrderStatus.cancelled,
        fulfillmentStatus: 'closed',
        cancelledAt: new Date(),
        cancelReason: input.reason,
        version: { increment: 1 },
      },
    });
    if (updated.count === 0) return null;

    await this.restoreReservedStockInTransaction(tx, order.id);
    await tx.scanOrderPaymentAttempt.updateMany({
      where: {
        orderId: order.id,
        status: {
          in: [
            ScanOrderPaymentAttemptStatus.created,
            ScanOrderPaymentAttemptStatus.paying,
          ],
        },
      },
      data: { status: ScanOrderPaymentAttemptStatus.closed },
    });
    await tx.scanOrderCouponUsage.updateMany({
      where: { orderId: order.id, status: 'locked' },
      data: { status: 'released', releasedAt: new Date() },
    });
    await tx.scanOrderStatusHistory.create({
      data: {
        orderId: order.id,
        storeId: order.storeId,
        fromStatus: ScanOrderStatus.pending_payment,
        toStatus: ScanOrderStatus.cancelled,
        operatorType: input.operatorType,
        operatorId: input.operatorId,
        reason: input.reason,
      },
    });
    return {
      orderId: order.id,
      storeId: order.storeId,
      sessionId: order.sessionId,
      status: ScanOrderStatus.cancelled,
      paymentStatus: 'unpaid',
      fulfillmentStatus: 'closed',
    };
  }

  async restoreReservedStockInTransaction(
    tx: Prisma.TransactionClient,
    orderId: number,
  ): Promise<void> {
    const order = await tx.scanOrders.findUniqueOrThrow({
      where: { id: orderId },
      select: { storeId: true },
    });
    const items = await tx.scanOrderItem.findMany({
      where: { orderId },
      select: {
        menuProductId: true,
        quantity: true,
        menuProduct: { select: { productId: true } },
        specs: { select: { specOptionId: true } },
      },
    });
    const plan = aggregateStockRelease(
      items.map((item) => ({
        menuProductId: item.menuProductId,
        quantity: item.quantity,
        productId: item.menuProduct.productId,
        specOptionIds: item.specs.map((spec) => spec.specOptionId),
      })),
    );
    await applyStockRelease(tx, order.storeId, plan);
  }
}
