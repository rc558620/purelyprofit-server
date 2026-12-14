import { Injectable, Logger } from '@nestjs/common';
import { ScanOrderStatus } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { CacheInvalidatorService } from '../../../redis/invalidator';
import { AlertService } from '../../../shared/alert/alert.service';
import type { RefundNotifyOutcome } from '../../../shared/refund-notify/refund-notify.types';
import { ScanOrderingRefundService } from '../../../purely-club/scan-ordering/scan-ordering-refund.service';
import {
  ClubWechatRefundService,
  type WechatRefundStatus,
} from '../../../purely-club/payments/club-wechat-refund.service';
import { ScanOrderingRefundTransitionService } from './scan-ordering-refund-transition.service';
import { ScanOrderingRefundRealtimeService } from './scan-ordering-refund-realtime.service';

/** 查单收敛汇总。 */
export interface ReconcileRefundSummary {
  scanned: number;
  settled: number;
  pending: number;
  failed: number;
}

/** 单笔退款查单结果收口输入。 */
export interface SettleRefundResultInput {
  orderId: number;
  refundNo: string;
  refundId: string;
  status: WechatRefundStatus;
}

/** 退款回调按单号收口输入。 */
export interface RefundNotifyByRefundNoInput {
  refundNo: string;
  status: WechatRefundStatus;
  refundId?: string;
}

/** 待收敛的退款任务（含查单所需门店号）。 */
interface ProcessingRefundTask {
  orderId: number;
  refundNo: string;
  merchantPaymentNo: string | null;
  order: { storeId: number };
}

type SettleOutcome = 'settled' | 'pending' | 'failed';

/**
 * 扫码点餐微信退款结果收口服务。
 *
 * 负责「微信已受理、未到终态」退款的查单收敛与回调实时收口，
 * 两条路径共用 {@link settleRefundResult} 保证重复通知幂等。
 */
@Injectable()
export class ScanOrderingOrderRefundWechatSettlementService {
  private readonly logger = new Logger(
    ScanOrderingOrderRefundWechatSettlementService.name,
  );

  constructor(
    private readonly prisma: PrismaService,
    private readonly refundService: ScanOrderingRefundService,
    private readonly wechatRefundService: ClubWechatRefundService,
    private readonly transitionService: ScanOrderingRefundTransitionService,
    private readonly realtimeService: ScanOrderingRefundRealtimeService,
    private readonly cacheInvalidatorService: CacheInvalidatorService,
    private readonly alertService: AlertService,
  ) {}

  /**
   * 退款结果查单收敛：把「微信已受理、未到终态」的退款推进到终态。
   *
   * - SUCCESS：落「已退款」并推送完成事件；
   * - ABNORMAL / CLOSED：任务落 failed 并告警，订单保持退款中等待人工核对；
   * - NOT_FOUND（微信侧无此退款单，说明上次请求没到达）：退回可重试，下一轮重新发起；
   * - PROCESSING / 查询失败：本轮跳过，下一轮继续。
   */
  async reconcileProcessingRefunds(
    limit = 50,
  ): Promise<ReconcileRefundSummary> {
    const tasks = await this.prisma.scanOrderRefundTask.findMany({
      where: {
        status: 'refunding',
        triggerType: { in: ['system_timeout', 'merchant_reject'] },
        order: { status: 'refunding', paymentStatus: 'refunding' },
      },
      orderBy: { updatedAt: 'asc' },
      take: Math.max(1, limit),
      select: {
        orderId: true,
        refundNo: true,
        merchantPaymentNo: true,
        // 门店随任务一起取回：查单要用门店维度的商户号，避免逐单再查一次订单
        order: { select: { storeId: true } },
      },
    });

    const summary: ReconcileRefundSummary = {
      scanned: tasks.length,
      settled: 0,
      pending: 0,
      failed: 0,
    };
    for (const task of tasks) {
      const outcome = await this.reconcileTask(task);
      summary[outcome] += 1;
    }
    return summary;
  }

  /**
   * 按退款单号处理微信退款结果回调（实时路径）。
   *
   * 与定时查单收敛共用同一落库实现 `settleRefundResult`，因此重复通知天然幂等：
   * 订单已不在退款中时直接返回 skipped，不会二次冲销销售单。
   */
  async applyRefundNotifyByRefundNo(
    input: RefundNotifyByRefundNoInput,
  ): Promise<RefundNotifyOutcome> {
    const task = await this.prisma.scanOrderRefundTask.findFirst({
      where: {
        refundNo: input.refundNo,
        triggerType: { in: ['system_timeout', 'merchant_reject'] },
      },
      select: { orderId: true, merchantPaymentNo: true },
    });
    if (!task) {
      // 单号不属于扫码点餐（理论上注册表前缀已过滤），直接视为无需处理
      this.logger.warn(
        `[scan-order-refund] 退款回调未找到对应任务 refundNo=${input.refundNo}`,
      );
      return 'skipped';
    }
    if (!task.merchantPaymentNo) {
      // 无微信支付单的退款（手工补录单线下退款）不会有真实渠道回调
      return 'skipped';
    }

    const outcome = await this.settleRefundResult({
      orderId: task.orderId,
      refundNo: input.refundNo,
      refundId: input.refundId ?? '',
      status: input.status,
    });
    if (outcome === 'settled') return 'settled';
    if (outcome === 'failed') return 'manual';
    return 'skipped';
  }

  /** 按查单结果收口单笔退款（终态成功 / 渠道异常 / 未到达）。 */
  async settleRefundResult(
    input: SettleRefundResultInput,
  ): Promise<SettleOutcome> {
    if (input.status === 'SUCCESS') return this.settleSuccess(input);
    if (input.status === 'ABNORMAL' || input.status === 'CLOSED') {
      return this.settleAbnormal(input);
    }
    if (input.status === 'NOT_FOUND') {
      // 上次退款请求未到达微信：退回可重试，下一轮用同一退款单号重新发起
      await this.refundService.markRefundTaskRetryable(
        input.orderId,
        input.refundNo,
        '微信侧无此退款单，等待重新发起',
      );
      return 'pending';
    }
    return 'pending';
  }

  /** 查单收敛单条任务：缺原支付单号或查单异常均计入失败。 */
  private async reconcileTask(
    task: ProcessingRefundTask,
  ): Promise<SettleOutcome> {
    if (!task.merchantPaymentNo) {
      await this.refundService.markRefundTaskRetryable(
        task.orderId,
        task.refundNo,
        '缺少微信原支付单号，无法核对退款结果',
      );
      return 'failed';
    }
    try {
      const { refundId, status } = await this.wechatRefundService.queryRefund({
        storeId: task.order.storeId,
        orderNo: task.merchantPaymentNo,
        refundNo: task.refundNo,
      });
      return await this.settleRefundResult({
        orderId: task.orderId,
        refundNo: task.refundNo,
        refundId,
        status,
      });
    } catch (error: unknown) {
      this.logger.error(
        `[scan-order-refund] 退款查单失败，下一轮重试 orderId=${task.orderId} refundNo=${task.refundNo}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return 'failed';
    }
  }

  /** 微信退款终态成功：事务内闭环并失效销售衍生缓存。 */
  private async settleSuccess(
    input: SettleRefundResultInput,
  ): Promise<SettleOutcome> {
    const order = await this.prisma.scanOrders.findUnique({
      where: { id: input.orderId },
      select: {
        id: true,
        storeId: true,
        version: true,
        status: true,
        paymentStatus: true,
      },
    });
    if (!order) return 'failed';
    // 已是终态（可能被其它路径收口过）：只补任务状态，不重复冲销
    if (
      order.status !== ScanOrderStatus.refunding ||
      order.paymentStatus !== 'refunding'
    ) {
      return 'pending';
    }
    const updated = await this.prisma.$transaction((tx) =>
      this.transitionService.completeRefund(tx, {
        orderId: input.orderId,
        storeId: order.storeId,
        version: order.version,
        operatorType: 'system',
        provider: { refundNo: input.refundNo, refundId: input.refundId },
      }),
    );
    await this.cacheInvalidatorService.invalidateSalesDerived(order.storeId);
    if (updated) this.realtimeService.publishRefundCompleted(updated);
    this.logger.log(
      `[scan-order-refund] 退款查单确认成功，已闭环 orderId=${input.orderId} refundNo=${input.refundNo}`,
    );
    return 'settled';
  }

  /** 微信退款终态异常：任务永久失败并告警，订单保持退款中待人工核对。 */
  private async settleAbnormal(
    input: SettleRefundResultInput,
  ): Promise<SettleOutcome> {
    await this.refundService.markRefundTaskFailedPermanently(
      input.orderId,
      input.refundNo,
      `微信退款终态异常（status=${input.status}），需人工核对`,
    );
    await this.alertService.send({
      level: 'error',
      title: '扫码点餐退款渠道异常，需人工处理',
      content:
        `orderId=${input.orderId} refundNo=${input.refundNo} status=${input.status}：` +
        '微信退款未成功出款，订单保持「退款中」，请到商户平台核对后手动处理',
      suppressKey: `scan-order-refund-manual:${input.refundNo}`,
    });
    return 'failed';
  }
}
