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
import type {
  AutoWechatRefundInput,
  AutoWechatRefundTriggerType,
  MerchantRefundFlowContext,
  RefundPaymentInfo,
  RefundProviderInfo,
  RetryWechatRefundInput,
} from './scan-ordering-refund.types';

/**
 * 退款受理后的补查次数与间隔（对齐团购券退款口径）。
 *
 * 微信 v3 常先回 PROCESSING、1~3 秒后才 SUCCESS；不补查就得等回调或 60s 收敛，
 * 商家会看到一张不必要的「退款中」卡片。
 */
const REFUND_PROCESSING_POLL_ATTEMPTS = 3;
const REFUND_PROCESSING_POLL_DELAY_MS = 1_000;

/**
 * 扫码点餐微信支付退款服务。
 *
 * 负责系统超时自动退款与失败重试：创建退款任务、调用微信退款 API，
 * 成功后闭环订单状态，失败则保留人工待处理任务由商家兜底。
 */
@Injectable()
export class ScanOrderingOrderRefundWechatService {
  private readonly logger = new Logger(
    ScanOrderingOrderRefundWechatService.name,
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
  private async runWechatRefund(input: {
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
  }): Promise<void> {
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
    const requested = await this.requestWechatRefund({
      orderId: input.orderId,
      storeId: input.storeId,
      merchantPaymentNo: input.paymentAttempt?.merchantPaymentNo ?? null,
      refundNo,
      amount: input.paidAmount,
      reason: input.reason,
    });
    // 微信常先回 PROCESSING、1~3 秒后才 SUCCESS：先短轮询补几次再决定是否停在退款中。
    // 不做这一步，商家每次拒单都要看到一张「退款中」卡片，等 30~60 秒才变已退款。
    const { provider, status } = await this.pollRefundTerminal({
      storeId: input.storeId,
      merchantPaymentNo: input.paymentAttempt?.merchantPaymentNo ?? null,
      refundNo,
      initial: requested,
    });
    // 短轮询后仍未出终态：不能落「已退款」，否则「已退款」变成只代表受理成功。
    // 订单保持退款中，由退款结果查单收敛（回调正常时秒级到，兜底一轮 60s）。
    if (provider && status !== 'SUCCESS') {
      await this.refundService.markRefundTaskProcessing(
        input.orderId,
        refundNo,
        `微信退款已受理，等待渠道终态（status=${status ?? 'UNKNOWN'}）`,
      );
      await this.realtimeService.publishOrderStatusAfterChange(input.orderId);
      this.logger.log(
        `[scan-order-refund] 微信退款已受理未终态 orderId=${input.orderId} refundNo=${refundNo} status=${status ?? 'UNKNOWN'}，等待查单收敛`,
      );
      return;
    }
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

  /**
   * 退款受理后的短轮询（对齐团购券退款口径）。
   *
   * 微信 v3 退款接口经常先返回 PROCESSING、1~3 秒后才给 SUCCESS。若直接放弃，
   * 商家每次拒单都会看到一张「退款中」卡片，要等回调或 60s 一轮的收敛才变已退款。
   * 这里最多补查 {@link REFUND_PROCESSING_POLL_ATTEMPTS} 次：商户操作本来就是
   * 点击后等待结果的交互，多等 2~3 秒换「立刻看到已退款」是值得的。
   *
   * 补查异常不改变结论：保持 PROCESSING 交给收敛任务，绝不用一次查单失败
   * 就判定成功/失败（资金链路不能猜）。
   */
  private async pollRefundTerminal(input: {
    storeId: number;
    merchantPaymentNo: string | null;
    refundNo: string;
    initial: { provider?: RefundProviderInfo; status?: WechatRefundStatus };
  }): Promise<{ provider?: RefundProviderInfo; status?: WechatRefundStatus }> {
    let current = input.initial;
    // 没有原支付单号（跳过真实退款）或已出终态时无需补查
    const accepted = current.provider;
    if (!accepted || current.status !== 'PROCESSING') return current;
    if (!input.merchantPaymentNo) return current;

    for (
      let attempt = 0;
      attempt < REFUND_PROCESSING_POLL_ATTEMPTS &&
      current.status === 'PROCESSING';
      attempt += 1
    ) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, REFUND_PROCESSING_POLL_DELAY_MS);
      });
      try {
        const queried = await this.wechatRefundService.queryRefund({
          storeId: input.storeId,
          orderNo: input.merchantPaymentNo,
          refundNo: input.refundNo,
        });
        current = {
          provider: {
            refundNo: input.refundNo,
            // 查单可能回空退款单号，保留首次受理时的单号
            refundId: queried.refundId || accepted.refundId,
          },
          status: queried.status,
        };
      } catch (error: unknown) {
        this.logger.warn(
          `[scan-order-refund] 退款补查失败，保持等待收敛 refundNo=${input.refundNo}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        return current;
      }
    }
    return current;
  }

  /**
   * 退款结果查单收敛：把「微信已受理、未到终态」的退款推进到终态。
   *
   * - SUCCESS：落「已退款」并推送完成事件；
   * - ABNORMAL / CLOSED：任务落 failed 并告警，订单保持退款中等待人工核对；
   * - NOT_FOUND（微信侧无此退款单，说明上次请求没到达）：退回可重试，下一轮重新发起；
   * - PROCESSING / 查询失败：本轮跳过，下一轮继续。
   */
  async reconcileProcessingRefunds(limit = 50): Promise<{
    scanned: number;
    settled: number;
    pending: number;
    failed: number;
  }> {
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

    const summary = {
      scanned: tasks.length,
      settled: 0,
      pending: 0,
      failed: 0,
    };
    for (const task of tasks) {
      if (!task.merchantPaymentNo) {
        await this.refundService.markRefundTaskRetryable(
          task.orderId,
          task.refundNo,
          '缺少微信原支付单号，无法核对退款结果',
        );
        summary.failed += 1;
        continue;
      }
      try {
        const { refundId, status } = await this.wechatRefundService.queryRefund(
          {
            storeId: task.order.storeId,
            orderNo: task.merchantPaymentNo,
            refundNo: task.refundNo,
          },
        );
        const outcome = await this.settleRefundResult({
          orderId: task.orderId,
          refundNo: task.refundNo,
          refundId,
          status,
        });
        summary[outcome] += 1;
      } catch (error: unknown) {
        summary.failed += 1;
        this.logger.error(
          `[scan-order-refund] 退款查单失败，下一轮重试 orderId=${task.orderId} refundNo=${task.refundNo}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
    return summary;
  }

  /**
   * 按退款单号处理微信退款结果回调（实时路径）。
   *
   * 与定时查单收敛共用同一落库实现 `settleRefundResult`，因此重复通知天然幂等：
   * 订单已不在退款中时直接返回 skipped，不会二次冲销销售单。
   */
  async applyRefundNotifyByRefundNo(input: {
    refundNo: string;
    status: WechatRefundStatus;
    refundId?: string;
  }): Promise<RefundNotifyOutcome> {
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
  private async settleRefundResult(input: {
    orderId: number;
    refundNo: string;
    refundId: string;
    status: WechatRefundStatus;
  }): Promise<'settled' | 'pending' | 'failed'> {
    if (input.status === 'SUCCESS') {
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

    if (input.status === 'ABNORMAL' || input.status === 'CLOSED') {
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
    } catch (error: unknown) {
      await this.markRetryFailed(input, error);
    }
  }

  /**
   * 调用微信退款 API。
   *
   * 缺失原支付单号时跳过调用（无可退渠道，按已退款口径记账），返回 provider 与
   * 微信侧状态：只有 SUCCESS 才允许落「已退款」，PROCESSING 必须保持退款中。
   * 微信原支付单号（out_trade_no）为支付尝试的商户单号。
   */
  private async requestWechatRefund(input: {
    orderId: number;
    storeId: number;
    merchantPaymentNo: string | null;
    refundNo: string;
    amount: number;
    reason: string;
  }): Promise<{
    provider?: RefundProviderInfo;
    status?: WechatRefundStatus;
  }> {
    if (!input.merchantPaymentNo) return {};
    try {
      const { refundId, status } = await this.wechatRefundService.requestRefund(
        {
          storeId: input.storeId,
          orderNo: input.merchantPaymentNo,
          refundNo: input.refundNo,
          totalFen: input.amount,
          refundFen: input.amount,
          reason: input.reason,
        },
      );
      return { provider: { refundNo: input.refundNo, refundId }, status };
    } catch (error: unknown) {
      // 失败原因回写必须按 orderId 定位任务（此前误传 storeId，导致失败原因写不进去）
      await this.refundService.markRefundTaskFailed(
        input.orderId,
        input.refundNo,
        error instanceof Error ? error.message : String(error),
      );
      throw error;
    }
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
