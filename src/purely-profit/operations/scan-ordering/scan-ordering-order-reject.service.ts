import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ScanOrderFulfillmentStatus, ScanOrderStatus } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { CacheInvalidatorService } from '../../../redis/invalidator';
import { isBalancePaymentChannel } from '../../../purely-club/payments/club-payment-channels.constants';
import { ScanOrderingUnpaidOrderClosureService } from '../../../purely-club/scan-ordering/scan-ordering-unpaid-order-closure.service';
import { ScanOrderingOrderRefundBalanceService } from './scan-ordering-order-refund-balance.service';
import { ScanOrderingOrderRefundWechatService } from './scan-ordering-order-refund-wechat.service';
import { ScanOrderingRefundStockRestoreService } from './scan-ordering-refund-stock-restore.service';
import { ScanOrderingRefundTransitionService } from './scan-ordering-refund-transition.service';
import { ScanOrderingRefundRealtimeService } from './scan-ordering-refund-realtime.service';
import type {
  MerchantRejectContext,
  MerchantRefundFlowContext,
} from './scan-ordering-refund.types';

/**
 * 扫码点餐商家拒单服务。
 *
 * 按支付状态与渠道分流：手工补录单直接关闭记账、未支付单直接关闭、
 * 余额支付原路退回、微信支付当场发起原路退款，并负责库存释放与实时推送。
 */
@Injectable()
export class ScanOrderingOrderRejectService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly balanceRefundService: ScanOrderingOrderRefundBalanceService,
    private readonly wechatRefundService: ScanOrderingOrderRefundWechatService,
    private readonly stockRestoreService: ScanOrderingRefundStockRestoreService,
    private readonly transitionService: ScanOrderingRefundTransitionService,
    private readonly realtimeService: ScanOrderingRefundRealtimeService,
    private readonly cacheInvalidatorService: CacheInvalidatorService,
    private readonly unpaidOrderClosureService: ScanOrderingUnpaidOrderClosureService,
  ) {}

  /** 按支付状态与渠道分流拒单：余额原路退款 / 微信自动退款 / 直接关闭。 */
  async dispatchRejectFlow(context: MerchantRejectContext): Promise<void> {
    const order = await this.findRejectableOrder(context);
    if (!order) throw new NotFoundException('扫码点餐订单不存在');
    // 手工补录单拒单：直接关闭（已收款请线下退还），同时创建 SaleOrder + 退款记录，
    // 使销售记录（sales-record）展示「已退款、利润¥0、金额+¥0、下单途径→支付方式」。
    if (order.manualEntry) {
      await this.closeManualEntryOrder(context);
      return;
    }
    if (order.paymentStatus !== 'paid') {
      // 待支付订单：商家点「拒绝」等价于关单（未收款，无需退款）。
      // 商家接单队列本身包含 pending_payment，若这里只按 pending_acceptance 拒单，
      // 待支付卡片点拒绝必然命中 0 行并 409「订单状态已变化」。
      if (order.status === ScanOrderStatus.pending_payment) {
        await this.closeUnpaidPendingPaymentOrder(context);
        return;
      }
      await this.rejectUnpaidOrder(context);
      return;
    }
    const attempt = order.paymentAttempts[0] ?? null;
    // 分流只认订单自身的实际支付渠道，不能按运行环境判断：
    // 非生产环境同样会收到真实微信支付（服务商联调），一旦按环境走余额退款，
    // 就会因为订单没有余额支付流水而 409「未找到原余额支付记录，无法退款」。
    if (isBalancePaymentChannel(attempt?.paymentChannel)) {
      await this.refundMarketingBalanceOrder(context);
      return;
    }
    await this.refundWechatOrder({
      ...context,
      paidAmount: order.paidAmount,
      paymentAttempt: attempt,
    });
  }

  /** 拒绝待支付订单：按未支付关单口径置 cancelled（释放预留库存、关闭在途支付尝试、
   * 释放券占用），与 C 端超时关单共用同一实现，避免两条链路账务口径分叉。 */
  private async closeUnpaidPendingPaymentOrder(
    context: MerchantRejectContext,
  ): Promise<void> {
    const closed = await this.unpaidOrderClosureService.close({
      orderId: context.orderId,
      expectedVersion: context.version,
      operatorType: 'merchant',
      operatorId: context.user.id,
      reason: context.reason,
    });
    if (!closed) throw new ConflictException('订单状态已变化，请刷新后重试');
  }

  /**
   * 手工补录单拒单/超时关闭：置 rejected + 释放预留库存 + 创建退款记账记录并推送。
   * 手工单已收款，真实退款由商家线下自行处理，系统仅保证账务展示一致。
   * @param fromStatus 订单当前状态（商家拒单为 pending_acceptance，系统超时可传 preparing）
   * @param operatorType 操作类型：merchant=商家 / system=系统超时自动关闭
   */
  async closeManualEntryOrder(
    context: MerchantRejectContext,
    fromStatus: ScanOrderStatus = ScanOrderStatus.pending_acceptance,
    operatorType = 'merchant',
  ): Promise<void> {
    const reason = `${context.reason}（手工录入单拒单，已收款项请线下退还）`;
    await this.prisma.$transaction(async (tx) => {
      // 置为 rejected + 释放预留库存（对应 rejectUnpaidOrder 的核心逻辑）
      const result = await tx.scanOrders.updateMany({
        where: {
          id: context.orderId,
          storeId: context.storeId,
          status: fromStatus,
          version: context.version,
        },
        data: {
          status: ScanOrderStatus.rejected,
          fulfillmentStatus: ScanOrderFulfillmentStatus.closed,
          version: { increment: 1 },
          rejectReason: reason,
        },
      });
      if (result.count === 0) {
        throw new ConflictException('订单状态已变化，请刷新后重试');
      }
      await this.stockRestoreService.restoreReservedStock(tx, context.orderId);
      // 创建 SaleOrder（bridge 自动识别 manualEntry，从 metadata 取支付方式）并退款
      // 使销售记录中出现一条「已退款、利润¥0」的记录
      await this.stockRestoreService.refundSaleOrder(
        tx,
        context.orderId,
        context.user,
      );
      // 记录状态历史
      await this.transitionService.createOrderStatusHistoryInTransaction(
        tx,
        {
          orderId: context.orderId,
          storeId: context.storeId,
          version: context.version,
          fromStatus,
          toStatus: ScanOrderStatus.rejected,
          operatorId: context.user.id,
          reason,
        },
        operatorType,
      );
    });
    // 事务内已创建销售单并冲销（manualEntry 场景：Bridge 建 SaleOrder 后立即写
    // SaleOrderRefund），因写链路收到 transactionClient 不自清缓存，此处补失效。
    await this.cacheInvalidatorService.invalidateSalesDerived(context.storeId);
    await this.realtimeService.publishOrderStatusAfterChange(context.orderId);
  }

  /** 拒绝未支付订单：置关闭状态、释放预留库存、记录历史并推送。
   * @param fromStatus 订单当前状态（商家拒单为 pending_acceptance，系统超时可传 preparing）。
   * @param operatorType 操作类型：merchant=商家 / system=系统超时自动关闭 */
  async rejectUnpaidOrder(
    context: MerchantRejectContext,
    fromStatus: ScanOrderStatus = ScanOrderStatus.pending_acceptance,
    operatorType = 'merchant',
  ): Promise<void> {
    const closed = await this.prisma.$transaction(async (tx) => {
      const result = await tx.scanOrders.updateMany({
        where: {
          id: context.orderId,
          storeId: context.storeId,
          version: context.version,
          status: fromStatus,
        },
        data: {
          status: ScanOrderStatus.rejected,
          fulfillmentStatus: ScanOrderFulfillmentStatus.closed,
          version: { increment: 1 },
          rejectReason: context.reason,
        },
      });
      if (result.count === 0) return false;
      // 释放下单时的预留库存（未接单订单仅释放预留，不恢复已扣减库存）
      await this.stockRestoreService.restoreReservedStock(tx, context.orderId);
      await this.transitionService.createOrderStatusHistoryInTransaction(
        tx,
        {
          orderId: context.orderId,
          storeId: context.storeId,
          version: context.version,
          fromStatus,
          toStatus: ScanOrderStatus.rejected,
          reason: context.reason,
        },
        operatorType,
      );
      return true;
    });
    if (!closed) {
      throw new ConflictException('订单状态已变化，请刷新后重试');
    }
    await this.realtimeService.publishOrderStatusAfterChange(context.orderId);
  }

  /** 营销余额订单原路退款：委托余额退款服务并推送完成事件。 */
  private async refundMarketingBalanceOrder(
    context: MerchantRejectContext,
  ): Promise<void> {
    const { user, ...input } = context;
    const updated = await this.balanceRefundService.refund(input, user);
    this.realtimeService.publishRefundCompleted(updated);
  }

  /**
   * 商家拒单自动退款：置退款中 → 建退款任务 → 调微信退款 API → 完成闭环。
   *
   * 商家点「确认拒绝」即发起真实退款，不再需要事后在退款中卡片上点「确认退款完成」
   * （该按钮已移除）；微信退款调用失败时订单停留退款中，由退款补偿任务重试。
   */
  private async refundWechatOrder(
    input: MerchantRefundFlowContext,
  ): Promise<void> {
    await this.wechatRefundService.initiateMerchantRejectRefund(input);
  }

  /** 查询待拒单订单（含最近一次成功支付尝试）。 */
  private findRejectableOrder(context: MerchantRejectContext) {
    return this.prisma.scanOrders.findFirst({
      where: { id: context.orderId, storeId: context.storeId },
      select: {
        id: true,
        status: true,
        paymentStatus: true,
        paidAmount: true,
        manualEntry: true,
        paymentAttempts: {
          where: { status: 'succeeded' },
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: {
            id: true,
            paymentChannel: true,
            merchantPaymentNo: true,
            providerTransactionId: true,
          },
        },
      },
    });
  }
}
