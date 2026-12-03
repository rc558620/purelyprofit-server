import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import type { Job } from 'bullmq';
import { ClubVoucherPaymentReconcileService } from '../purely-club/voucher-orders/club-voucher-payment-reconcile.service';
import type { ClubVoucherPaymentReconcileSummary } from '../purely-club/voucher-orders/club-voucher-payment-reconcile.service';

/** 队列名：注册 / 注入 / 消费三处共用 */
export const CLUB_VOUCHER_PAYMENT_RECONCILE_QUEUE =
  'club-voucher-payment-reconcile';

/**
 * 团购券未支付订单补偿任务。
 *
 * 微信支付回调不可达（隧道挂掉、重投耗尽）时，订单只能等用户返回小程序
 * 才被前端主动查单落账，表现为「支付成功但商家端订单不出现」。
 * 本任务由服务端主动查单，把这段「必须点返回商家才出现」的等待去掉。
 *
 * concurrency=1：查单本身有订单级 Redis 节流，串行执行进一步降低商户接口压力。
 */
@Processor(CLUB_VOUCHER_PAYMENT_RECONCILE_QUEUE, {
  concurrency: 1,
})
export class ClubVoucherPaymentReconcileProcessor extends WorkerHost {
  private readonly logger = new Logger(
    ClubVoucherPaymentReconcileProcessor.name,
  );

  constructor(
    private readonly reconcileService: ClubVoucherPaymentReconcileService,
  ) {
    super();
  }

  async process(): Promise<ClubVoucherPaymentReconcileSummary> {
    return this.reconcileService.reconcile();
  }

  @OnWorkerEvent('ready')
  onReady(): void {
    this.logger.log('[club-voucher-payment-reconcile-processor] worker ready');
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job | undefined, error: Error): void {
    this.logger.error(
      `[club-voucher-payment-reconcile-processor] job failed id=${
        job?.id ?? 'unknown'
      } reason=${error.message}`,
      error.stack,
    );
  }
}
