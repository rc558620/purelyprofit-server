import { Injectable } from '@nestjs/common';
import { Prisma, ScanOrderRefundTaskStatus } from '@prisma/client';
import { randomBytes } from 'node:crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { ScanOrderingRealtimeService } from './scan-ordering-realtime.service';

export interface CreateRefundTaskInput {
  orderId: number;
  storeId: number;
  paymentAttemptId?: number | null;
  triggerType: 'anomalous_payment' | 'merchant_reject' | 'system_timeout';
  refundAmount: number;
  merchantPaymentNo?: string | null;
  providerTransactionId?: string | null;
  operatorType?: string;
  operatorId?: number | null;
  failureReason?: string | null;
  /**
   * 已有活跃退款任务时把本次金额累加到该任务上（多次多收都要退全）。
   * 缺省 false：商家拒单等场景保持「一单一条任务、金额不变」的既有语义。
   */
  accumulateAmount?: boolean;
}

/** 扫码点餐退款单号前缀：退款回调按此前缀路由到扫码点餐处理器（团购券为 RFVC） */
export const SCAN_ORDERING_REFUND_NO_PREFIX = 'SR';

/** 扫码点餐退款任务服务，仅由系统异常支付与商家拒单流程创建任务。 */
@Injectable()
export class ScanOrderingRefundService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly realtimeService: ScanOrderingRealtimeService,
  ) {}

  async createRefundTask(
    input: CreateRefundTaskInput,
    tx?: Prisma.TransactionClient,
  ): Promise<string> {
    const create = async (
      client: Prisma.TransactionClient,
    ): Promise<string> => {
      // 库内对 orderId 做了「唯一活跃退款任务」约束，同一订单只能有一条待处理任务
      const existing = await client.scanOrderRefundTask.findFirst({
        where: {
          orderId: input.orderId,
          status: { in: ['pending', 'refunding', 'manual_pending'] },
        },
        select: { refundNo: true, refundAmount: true },
      });
      if (existing) {
        if (input.accumulateAmount) {
          await client.scanOrderRefundTask.update({
            where: { refundNo: existing.refundNo },
            data: {
              refundAmount: existing.refundAmount + input.refundAmount,
              failureReason: input.failureReason,
            },
          });
        }
        return existing.refundNo;
      }
      const refundNo = this.refundNo();
      await client.scanOrderRefundTask.create({
        data: {
          orderId: input.orderId,
          storeId: input.storeId,
          paymentAttemptId: input.paymentAttemptId,
          triggerType: input.triggerType,
          refundNo,
          refundAmount: input.refundAmount,
          merchantPaymentNo: input.merchantPaymentNo,
          providerTransactionId: input.providerTransactionId,
          operatorType: input.operatorType ?? 'system',
          operatorId: input.operatorId,
          failureReason: input.failureReason,
          status: ScanOrderRefundTaskStatus.manual_pending,
        },
      });
      return refundNo;
    };
    if (tx) return create(tx);
    return this.prisma.$transaction(create);
  }

  async createRefundTaskInTransaction(
    tx: Prisma.TransactionClient,
    input: CreateRefundTaskInput,
  ): Promise<void> {
    await this.createRefundTask(input, tx);
  }

  publishRefundStatusChanged(payload: {
    storeId: number;
    orderId: number;
    sessionId: number | null;
    status: string;
    paymentStatus: string;
    fulfillmentStatus: string;
  }): void {
    this.realtimeService.publishOrderStatusChanged(payload);
  }

  async markRefundTaskFailed(
    orderId: number,
    refundNo: string,
    failureReason: string,
  ): Promise<void> {
    await this.prisma.scanOrderRefundTask.updateMany({
      where: { orderId, refundNo, status: 'manual_pending' },
      data: { failureReason, processedAt: null, updatedAt: new Date() },
    });
  }

  /**
   * 微信退款已受理但未到终态（PROCESSING）：任务置 refunding。
   *
   * 与「受理失败」区分开：这一类**不能再重复发起退款**，只能等回调或查单收敛，
   * 否则每轮重试都会在微信侧生成一条新的退款申请。
   */
  async markRefundTaskProcessing(
    orderId: number,
    refundNo: string,
    reason: string,
  ): Promise<void> {
    await this.prisma.scanOrderRefundTask.updateMany({
      where: {
        orderId,
        refundNo,
        status: { in: ['pending', 'manual_pending', 'refunding'] },
      },
      data: {
        status: ScanOrderRefundTaskStatus.refunding,
        failureReason: reason,
        updatedAt: new Date(),
      },
    });
  }

  /** 退款确认失败（ABNORMAL / CLOSED 等终态失败）：任务落 failed，等待人工核对。 */
  async markRefundTaskFailedPermanently(
    orderId: number,
    refundNo: string,
    failureReason: string,
  ): Promise<void> {
    await this.prisma.scanOrderRefundTask.updateMany({
      where: {
        orderId,
        refundNo,
        status: {
          in: [
            ScanOrderRefundTaskStatus.pending,
            ScanOrderRefundTaskStatus.manual_pending,
            ScanOrderRefundTaskStatus.refunding,
          ],
        },
      },
      data: {
        status: ScanOrderRefundTaskStatus.failed,
        failureReason,
        processedAt: new Date(),
        updatedAt: new Date(),
      },
    });
  }

  /** 查单结果为「微信侧无此退款单」：退回可重试状态，下一轮重新发起（退款单号幂等）。 */
  async markRefundTaskRetryable(
    orderId: number,
    refundNo: string,
    failureReason: string,
  ): Promise<void> {
    await this.prisma.scanOrderRefundTask.updateMany({
      where: {
        orderId,
        refundNo,
        status: { in: ['pending', 'refunding'] },
      },
      data: {
        status: ScanOrderRefundTaskStatus.manual_pending,
        failureReason,
        processedAt: null,
        updatedAt: new Date(),
      },
    });
  }

  async markRefundTaskSucceededInTransaction(
    tx: Prisma.TransactionClient,
    params: {
      orderId: number;
      providerRefundNo?: string | null;
      providerRefundId?: string | null;
    },
  ): Promise<void> {
    await tx.scanOrderRefundTask.updateMany({
      where: {
        orderId: params.orderId,
        status: { in: ['pending', 'refunding', 'manual_pending'] },
      },
      data: {
        status: ScanOrderRefundTaskStatus.succeeded,
        processedAt: new Date(),
        refundSucceededAt: new Date(),
        providerRefundNo: params.providerRefundNo,
        providerRefundId: params.providerRefundId,
        // 必须清掉过程中的失败/等待原因：任务已成功却还挂着「等待渠道终态」
        // 会让排查与看板误判这单尚未退款
        failureReason: null,
      },
    });
  }

  private refundNo(): string {
    return `${SCAN_ORDERING_REFUND_NO_PREFIX}${Date.now()}${randomBytes(4).toString('hex').toUpperCase()}`;
  }
}
