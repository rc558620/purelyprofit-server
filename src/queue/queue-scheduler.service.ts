import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import type { CachePrewarmJobData } from './cache-prewarm.processor';
import type { RetentionCleanupJobData } from './retention-cleanup.processor';
import type { SaleOrderItemsArchiveJobData } from './sale-order-items-archive.processor';
import { PROFIT_PAYMENT_RECONCILE_QUEUE } from './profit-payment-reconcile.processor';
import { CLUB_VOUCHER_ORDER_EXPIRY_QUEUE } from './club-voucher-order-expiry.processor';
import { CLUB_VOUCHER_REFUND_RECONCILE_QUEUE } from './club-voucher-refund-reconcile.processor';
import { CLUB_VOUCHER_PAYMENT_RECONCILE_QUEUE } from './club-voucher-payment-reconcile.processor';
import { SCAN_ORDERING_PAYMENT_RECONCILE_QUEUE } from './scan-ordering-payment-reconcile.processor';
import { SELF_ORDERING_PAYMENT_RECONCILE_QUEUE } from './self-ordering-payment-reconcile.processor';
import { registerProfitSchedulerJobs } from './queue-scheduler-profit.jobs';
import { registerClubSchedulerJobs } from './queue-scheduler-club.jobs';

/**
 * 队列调度服务
 *
 * 功能：
 * - 应用启动时自动注册 repeatable jobs（定时任务）
 * - 管理 cache-prewarm、space-auto-checkout 等周期性任务
 *
 * 具体各队列的注册逻辑按产品线拆到：
 * - `queue-scheduler-profit.jobs.ts`：商家端经营 / 平台侧队列
 * - `queue-scheduler-club.jobs.ts`：C 端会员与支付补偿队列
 *
 * 注意：
 * - BullMQ repeatable jobs 元数据存储在 Redis，多 worker 共享
 * - 应用重启后任务自动恢复，无需重新注册（除非 pattern 变更）
 * - 任务实际执行由 worker 抢占（基于 Redis BLPOP），天然支持多 worker 负载均衡
 */
@Injectable()
export class QueueSchedulerService implements OnModuleInit {
  private readonly logger = new Logger(QueueSchedulerService.name);

  constructor(
    private readonly configService: ConfigService,
    @InjectQueue('cache-prewarm')
    private readonly cachePrewarmQueue: Queue<CachePrewarmJobData>,
    @InjectQueue('space-auto-checkout')
    private readonly spaceAutoCheckoutQueue: Queue<void>,
    @InjectQueue('space-live-preview')
    private readonly spaceLivePreviewQueue: Queue<void>,
    @InjectQueue('scan-ordering-session-archive')
    private readonly scanOrderingSessionArchiveQueue: Queue<void>,
    @InjectQueue('retention-cleanup')
    private readonly retentionCleanupQueue: Queue<RetentionCleanupJobData>,
    @InjectQueue('sale-order-items-archive')
    private readonly saleOrderItemsArchiveQueue: Queue<SaleOrderItemsArchiveJobData>,
    @InjectQueue('sms-broadcast-recovery')
    private readonly smsBroadcastRecoveryQueue: Queue<void>,
    @InjectQueue('sms-delivery-reconcile')
    private readonly smsDeliveryReconcileQueue: Queue<void>,
    @InjectQueue(PROFIT_PAYMENT_RECONCILE_QUEUE)
    private readonly profitPaymentReconcileQueue: Queue<void>,
    @InjectQueue(CLUB_VOUCHER_ORDER_EXPIRY_QUEUE)
    private readonly clubVoucherOrderExpiryQueue: Queue<void>,
    @InjectQueue(CLUB_VOUCHER_REFUND_RECONCILE_QUEUE)
    private readonly clubVoucherRefundReconcileQueue: Queue<void>,
    @InjectQueue(CLUB_VOUCHER_PAYMENT_RECONCILE_QUEUE)
    private readonly clubVoucherPaymentReconcileQueue: Queue<void>,
    @InjectQueue(SCAN_ORDERING_PAYMENT_RECONCILE_QUEUE)
    private readonly scanOrderingPaymentReconcileQueue: Queue<void>,
    @InjectQueue(SELF_ORDERING_PAYMENT_RECONCILE_QUEUE)
    private readonly selfOrderingPaymentReconcileQueue: Queue<void>,
  ) {}

  async onModuleInit(): Promise<void> {
    await registerProfitSchedulerJobs(this.configService, this.logger, {
      cachePrewarmQueue: this.cachePrewarmQueue,
      spaceAutoCheckoutQueue: this.spaceAutoCheckoutQueue,
      spaceLivePreviewQueue: this.spaceLivePreviewQueue,
      scanOrderingSessionArchiveQueue: this.scanOrderingSessionArchiveQueue,
      retentionCleanupQueue: this.retentionCleanupQueue,
      saleOrderItemsArchiveQueue: this.saleOrderItemsArchiveQueue,
      smsBroadcastRecoveryQueue: this.smsBroadcastRecoveryQueue,
      smsDeliveryReconcileQueue: this.smsDeliveryReconcileQueue,
      profitPaymentReconcileQueue: this.profitPaymentReconcileQueue,
    });

    await registerClubSchedulerJobs(this.configService, this.logger, {
      clubVoucherOrderExpiryQueue: this.clubVoucherOrderExpiryQueue,
      clubVoucherRefundReconcileQueue: this.clubVoucherRefundReconcileQueue,
      clubVoucherPaymentReconcileQueue: this.clubVoucherPaymentReconcileQueue,
      scanOrderingPaymentReconcileQueue: this.scanOrderingPaymentReconcileQueue,
      selfOrderingPaymentReconcileQueue: this.selfOrderingPaymentReconcileQueue,
    });
  }
}
