import { Injectable, Logger } from '@nestjs/common';
import { ScanOrderStatus } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { CacheInvalidatorService } from '../../../redis/invalidator';
import type { RefundNotifyOutcome } from '../../../shared/refund-notify/refund-notify.types';
import { ScanOrderingRefundService } from '../../../purely-club/scan-ordering/scan-ordering-refund.service';
import type { WechatRefundStatus } from '../../../purely-club/payments/club-wechat-refund.service';
import { ScanOrderingRefundTransitionService } from './scan-ordering-refund-transition.service';
import { ScanOrderingRefundRealtimeService } from './scan-ordering-refund-realtime.service';
import { ScanOrderingOrderRefundWechatChannelService } from './scan-ordering-order-refund-wechat-channel.service';
import {
  ScanOrderingOrderRefundWechatSettlementService,
  type ReconcileRefundSummary,
  type RefundNotifyByRefundNoInput,
} from './scan-ordering-order-refund-wechat-settlement.service';
import { ScanOrderingOrderRefundWechatRetryService } from './scan-ordering-order-refund-wechat-retry.service';
import type {
  AutoWechatRefundInput,
  AutoWechatRefundTriggerType,
  MerchantRefundFlowContext,
  RefundPaymentInfo,
  RefundProviderInfo,
  RetryWechatRefundInput,
} from './scan-ordering-refund.types';

/** 微信退款统一执行链路输入（商家拒单 / 系统超时共用）。 */
interface WechatRefundFlowInput {
  orderId: number;
  storeId: number;
  version: number;
  fromStatus?: ScanOrderStatus;
  reason: string;
  paidAmount: number;
  paymentAttempt: RefundPaymentInfo | null;
  triggerType: AutoWechatRefundTriggerType;
  operatorType: string;
  operatorId?: number;
  failureReason: string;
}

/**
 * 扫码点餐微信支付退款服务（门面）。
 *
 * 负责系统超时自动退款与失败重试的编排：创建退款任务、调用微信退款、
 * 成功后闭环订单状态；渠道交互、结果收口、失败重试拆到子服务。
 */
@Injectable()
export class ScanOrderingOrderRefundWechatService {
  private readonly logger = new Logger(
    ScanOrderingOrderRefundWechatService.name,
  );

  constructor(
    private readonly prisma: PrismaService,
    private readonly refundService: ScanOrderingRefundService,
    private readonly transitionService: ScanOrderingRefundTransitionService,
    private readonly realtimeService: ScanOrderingRefundRealtimeService,
    private readonly cacheInvalidatorService: CacheInvalidatorService,
    private readonly channelService: ScanOrderingOrderRefundWechatChannelService,
    private readonly settlementService: ScanOrderingOrderRefundWechatSettlementService,
    private readonly retryService: ScanOrderingOrderRefundWechatRetryService,
  ) {}

  /**
   * 商家拒单微信退款：置退款中 → 建任务 → 调微信退款 API → 完成闭环。
   *
   * 与系统超时退款共用同一实现：商家点「确认拒绝」即发起真实退款，
   * 不再需要商家事后在退款中卡片上点「确认退款完成」。
   * 微信 API 失败时订单停留退款中、任务转人工待处理，由补偿任务重试兜底。
   */
  async initiateMerchantRejectRefund(
    input: MerchantRefundFlowContext,
  ): Promise<void> {
    await this.runWechatRefund({
      orderId: input.orderId,
      storeId: input.storeId,
      version: input.version,
      reason: input.reason,
      paidAmount: input.paidAmount,
      paymentAttempt: input.paymentAttempt,
      triggerType: 'merchant_reject',
      operatorType: 'merchant',
      operatorId: input.user.id,
      failureReason: `商家拒单自动退款：${input.reason}`,
    });
  }

  /** 系统超时微信退款：置退款中 → 建任务 → 调微信 API → 完成闭环。
   * 微信 API 调用失败时订单停留在退款中、任务为人工待处理，由重试任务兜底。 */
  async initiateAutoWechatRefund(input: AutoWechatRefundInput): Promise<void> {
    await this.runWechatRefund({
      orderId: input.orderId,
      storeId: input.storeId,
      version: input.version,
      fromStatus: input.fromStatus,
      reason: input.reason,
      paidAmount: input.paidAmount,
      paymentAttempt: input.paymentAttempt,
      triggerType: 'system_timeout',
      operatorType: 'system',
      failureReason: `系统超时自动退款：${input.reason}`,
    });
  }

  /**
   * 微信退款的统一执行链路（商家拒单 / 系统超时共用）。
   *
   * 顺序固定：抢占订单状态 → 建退款任务（第三方退款单号幂等键）→ 调微信退款
   * → 事务内完成闭环（订单置已退款、归还库存、冲销销售单）→ 推送完成事件。
   */
  private async runWechatRefund(input: WechatRefundFlowInput): Promise<void> {
    // 置退款中会推进乐观锁版本，闭环必须用新版本，否则条件更新命中 0 行、
    // 订单会卡在退款中（微信侧其实已经退了）
    const refundingVersion = await this.transitionService.markOrderRefunding(
      {
        orderId: input.orderId,
        storeId: input.storeId,
        version: input.version,
        reason: input.reason,
      },
      input.fromStatus,
    );
    const refundNo = await this.refundService.createRefundTask({
      orderId: input.orderId,
      storeId: input.storeId,
      paymentAttemptId: input.paymentAttempt?.id ?? null,
      triggerType: input.triggerType,
      refundAmount: input.paidAmount,
      merchantPaymentNo: input.paymentAttempt?.merchantPaymentNo ?? null,
      providerTransactionId:
        input.paymentAttempt?.providerTransactionId ?? null,
      operatorType: input.operatorType,
      operatorId: input.operatorId ?? null,
      failureReason: input.failureReason,
    });
    // 置退款中后立即广播一次：顾客端（purelyClub）与商家端都靠这条事件
    // 把卡片从「待接单」切到「退款中」。缺了它，微信几秒内就返回 SUCCESS 时
    // 两端都只看到「待接单 → 已退款」的跳变，退款中状态被吞掉。
    await this.realtimeService.publishOrderStatusAfterChange(input.orderId);
    const merchantPaymentNo = input.paymentAttempt?.merchantPaymentNo ?? null;
    const requested = await this.channelService.requestWechatRefund({
      orderId: input.orderId,
      storeId: input.storeId,
      merchantPaymentNo,
      refundNo,
      amount: input.paidAmount,
      reason: input.reason,
    });
    // 微信常先回 PROCESSING、1~3 秒后才 SUCCESS：先短轮询补几次再决定是否停在退款中。
    // 不做这一步，商家每次拒单都要看到一张「退款中」卡片，等 30~60 秒才变已退款。
    const { provider, status } = await this.channelService.pollRefundTerminal({
      storeId: input.storeId,
      merchantPaymentNo,
      refundNo,
      initial: requested,
    });
    // 短轮询后仍未出终态：不能落「已退款」，否则「已退款」变成只代表受理成功。
    // 订单保持退款中，由退款结果查单收敛（回调正常时秒级到，兜底一轮 60s）。
    if (provider && status !== 'SUCCESS') {
      await this.handleProcessingRefund(input.orderId, refundNo, status);
      return;
    }
    await this.settleWechatRefund(input, refundingVersion, provider);
  }

  /** 渠道已受理未终态：任务转「等待渠道终态」，订单保持退款中并广播。 */
  private async handleProcessingRefund(
    orderId: number,
    refundNo: string,
    status?: WechatRefundStatus,
  ): Promise<void> {
    await this.refundService.markRefundTaskProcessing(
      orderId,
      refundNo,
      `微信退款已受理，等待渠道终态（status=${status ?? 'UNKNOWN'}）`,
    );
    await this.realtimeService.publishOrderStatusAfterChange(orderId);
    this.logger.log(
      `[scan-order-refund] 微信退款已受理未终态 orderId=${orderId} refundNo=${refundNo} status=${status ?? 'UNKNOWN'}，等待查单收敛`,
    );
  }

  /** 事务内完成微信退款闭环，提交后失效销售衍生缓存并推送完成事件。 */
  private async settleWechatRefund(
    input: WechatRefundFlowInput,
    refundingVersion: number,
    provider?: RefundProviderInfo,
  ): Promise<void> {
    const updated = await this.prisma.$transaction((tx) =>
      this.transitionService.completeRefund(tx, {
        orderId: input.orderId,
        storeId: input.storeId,
        version: refundingVersion,
        operatorType: input.operatorType,
        operatorId: input.operatorId,
        provider,
      }),
    );
    // 事务内已冲销销售单（SaleOrderRefund），提交后立即失效销售衍生缓存，
    // 避免商家端在缓存 TTL 内看到未回退的营业额。
    await this.cacheInvalidatorService.invalidateSalesDerived(input.storeId);
    if (updated) this.realtimeService.publishRefundCompleted(updated);
  }

  /** 退款结果查单收敛：推进「微信已受理、未到终态」的退款到终态。 */
  async reconcileProcessingRefunds(
    limit = 50,
  ): Promise<ReconcileRefundSummary> {
    return this.settlementService.reconcileProcessingRefunds(limit);
  }

  /** 按退款单号处理微信退款结果回调（实时路径，与查单收敛共用落库实现）。 */
  async applyRefundNotifyByRefundNo(
    input: RefundNotifyByRefundNoInput,
  ): Promise<RefundNotifyOutcome> {
    return this.settlementService.applyRefundNotifyByRefundNo(input);
  }

  /** 重试退款中订单：复用原退款单号，避免第三方重复生成退款单。 */
  async retryAutoWechatRefund(input: RetryWechatRefundInput): Promise<void> {
    await this.retryService.retryAutoWechatRefund(input);
  }
}
