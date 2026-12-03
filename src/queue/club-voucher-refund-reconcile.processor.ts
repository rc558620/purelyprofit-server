import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import type { Job } from 'bullmq';
import { ClubVoucherRefundReconcileService } from '../purely-club/voucher-orders/club-voucher-refund-reconcile.service';
import type { ClubVoucherRefundReconcileSummary } from '../purely-club/voucher-orders/club-voucher-refund-reconcile.service';

/** 队列名：注册 / 注入 / 消费三处共用，禁止另写字面量 */
export const CLUB_VOUCHER_REFUND_RECONCILE_QUEUE =
  'club-voucher-refund-reconcile';

/**
 * 团购券中断退款补偿定时任务。
 *
 * 退款断在「占位已写、终态未落」时，订单永久停在 pending（商家端一直显示待接单），
 * 且券已被占位与开台/核销互斥。补偿任务主动查单，把能收敛的收敛、该释放的释放。
 *
 * - concurrency=1：单 worker 内串行，配合退款服务的条件更新保证不重复落库；
 * - 多 worker 环境由 BullMQ repeatable job 保证只有一个实例执行。
 */
@Processor(CLUB_VOUCHER_REFUND_RECONCILE_QUEUE, {
  concurrency: 1,
})
export class ClubVoucherRefundReconcileProcessor extends WorkerHost {
  private readonly logger = new Logger(
    ClubVoucherRefundReconcileProcessor.name,
  );

  constructor(
    private readonly reconcileService: ClubVoucherRefundReconcileService,
  ) {
    super();
  }

  async process(): Promise<ClubVoucherRefundReconcileSummary> {
    return this.reconcileService.reconcile();
  }

  @OnWorkerEvent('ready')
  onReady(): void {
    this.logger.log('[club-voucher-refund-reconcile-processor] worker ready');
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job | undefined, error: Error): void {
    this.logger.error(
      `[club-voucher-refund-reconcile-processor] job failed id=${
        job?.id ?? 'unknown'
      } reason=${error.message}`,
      error.stack,
    );
  }
}
