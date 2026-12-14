import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { CacheInvalidatorService } from '../../../redis/invalidator';
import { AlertService } from '../../../shared/alert/alert.service';
import { ScanOrderingRefundService } from '../../../purely-club/scan-ordering/scan-ordering-refund.service';
import { ClubWechatRefundService } from '../../../purely-club/payments/club-wechat-refund.service';
import { ScanOrderingRefundTransitionService } from './scan-ordering-refund-transition.service';
import { ScanOrderingRefundRealtimeService } from './scan-ordering-refund-realtime.service';
import type { RetryWechatRefundInput } from './scan-ordering-refund.types';

/**
 * 扫码点餐微信退款重试服务。
 *
 * 复用原退款单号重新发起微信退款，达到最大重试次数后标记失败并告警；
 * 订单保持「退款中」由人工兜底。
 */
@Injectable()
export class ScanOrderingOrderRefundWechatRetryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly refundService: ScanOrderingRefundService,
    private readonly wechatRefundService: ClubWechatRefundService,
    private readonly transitionService: ScanOrderingRefundTransitionService,
    private readonly realtimeService: ScanOrderingRefundRealtimeService,
    private readonly cacheInvalidatorService: CacheInvalidatorService,
    private readonly alertService: AlertService,
  ) {}

  /** 重试退款中订单：复用原退款单号，避免第三方重复生成退款单。 */
  async retryAutoWechatRefund(input: RetryWechatRefundInput): Promise<void> {
    const task = await this.findRetryableTask(input);
    if (!task || task.retryCount !== input.retryCount) return;
    const updatedTask = await this.prisma.scanOrderRefundTask.updateMany({
      where: {
        orderId: input.orderId,
        refundNo: input.refundNo,
        status: 'manual_pending',
        retryCount: input.retryCount,
      },
      data: {
        status: 'refunding',
        retryCount: { increment: 1 },
        failureReason: null,
      },
    });
    if (updatedTask.count === 0) return;
    try {
      if (!task.merchantPaymentNo) {
        throw new Error('缺少微信原支付单号');
      }
      const { refundId, status } = await this.wechatRefundService.requestRefund(
        {
          storeId: input.storeId,
          orderNo: task.merchantPaymentNo,
          refundNo: input.refundNo,
          totalFen: task.refundAmount,
          refundFen: task.refundAmount,
          reason: '自动退款重试',
        },
      );
      // 受理未终态：保持退款中，交给退款查单收敛，绝不重复发起
      if (status !== 'SUCCESS') {
        await this.refundService.markRefundTaskProcessing(
          input.orderId,
          input.refundNo,
          `微信退款已受理，等待渠道终态（status=${status}）`,
        );
        return;
      }
      await this.completeRetriedRefund(input, refundId);
    } catch (error: unknown) {
      await this.markRetryFailed(input, error);
    }
  }

  /** 事务内完成重试成功闭环，并失效销售衍生缓存。 */
  private async completeRetriedRefund(
    input: RetryWechatRefundInput,
    refundId: string,
  ): Promise<void> {
    const updated = await this.prisma.$transaction((tx) =>
      this.transitionService.completeRefund(tx, {
        orderId: input.orderId,
        storeId: input.storeId,
        version: input.version,
        operatorType: 'system',
        provider: { refundNo: input.refundNo, refundId },
      }),
    );
    // 事务内已冲销销售单（SaleOrderRefund），提交后立即失效销售衍生缓存。
    await this.cacheInvalidatorService.invalidateSalesDerived(input.storeId);
    if (updated) this.realtimeService.publishRefundCompleted(updated);
  }

  /** 查询可重试的自动退款任务（系统超时 / 商家拒单共用同一重试链路）。 */
  private findRetryableTask(input: RetryWechatRefundInput) {
    return this.prisma.scanOrderRefundTask.findFirst({
      where: {
        orderId: input.orderId,
        refundNo: input.refundNo,
        status: { in: ['manual_pending', 'refunding'] },
        triggerType: { in: ['system_timeout', 'merchant_reject'] },
      },
      select: { merchantPaymentNo: true, refundAmount: true, retryCount: true },
    });
  }

  /** 重试失败：回写失败原因，达到最大重试次数后标记失败、告警并抛出。 */
  private async markRetryFailed(
    input: RetryWechatRefundInput,
    error: unknown,
  ): Promise<void> {
    const failed = input.retryCount + 1 >= input.maxRetries;
    const reason = error instanceof Error ? error.message : String(error);
    await this.prisma.scanOrderRefundTask.updateMany({
      where: {
        orderId: input.orderId,
        refundNo: input.refundNo,
        status: 'refunding',
        retryCount: input.retryCount + 1,
      },
      data: {
        status: failed ? 'failed' : 'manual_pending',
        failureReason: reason,
        processedAt: failed ? new Date() : null,
        updatedAt: new Date(),
      },
    });
    if (!failed) return;
    // 自动退款已无人工入口：重试用尽必须告警，否则订单会静默卡在「退款中」
    await this.alertService.send({
      level: 'error',
      title: '扫码点餐退款重试已用尽，需人工处理',
      content:
        `orderId=${input.orderId} refundNo=${input.refundNo}：累计重试 ${input.retryCount + 1} 次仍失败（${reason}），` +
        '订单保持「退款中」，请到商户平台核对后手动处理',
      suppressKey: `scan-order-refund-exhausted:${input.refundNo}`,
    });
    throw error;
  }
}
