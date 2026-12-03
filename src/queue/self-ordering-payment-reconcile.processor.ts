import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import type { Job } from 'bullmq';
import { ClubSelfOrderingPaymentReconcileService } from '../purely-club/self-ordering/club-self-ordering-payment-reconcile.service';
import type { SelfOrderingPaymentReconcileSummary } from '../purely-club/self-ordering/club-self-ordering-payment-reconcile.service';

/** 队列名：注册 / 注入 / 消费三处共用 */
export const SELF_ORDERING_PAYMENT_RECONCILE_QUEUE =
  'self-ordering-payment-reconcile';

/**
 * 自助下单未支付订单补偿任务。
 *
 * 微信支付回调不可达（隧道挂掉、重投耗尽）时，订单只能等顾客返回小程序
 * 才被前端主动查单落账，表现为「支付成功但商家端一直收不到加单通知」，
 * 空间账单也会少算这笔金额。本任务由服务端主动查单，把这段等待去掉。
 *
 * concurrency=1：查单本身有订单级 Redis 节流，串行执行进一步降低商户接口压力。
 */
@Processor(SELF_ORDERING_PAYMENT_RECONCILE_QUEUE, {
  concurrency: 1,
})
export class SelfOrderingPaymentReconcileProcessor extends WorkerHost {
  private readonly logger = new Logger(
    SelfOrderingPaymentReconcileProcessor.name,
  );

  constructor(
    private readonly reconcileService: ClubSelfOrderingPaymentReconcileService,
  ) {
    super();
  }

  async process(): Promise<SelfOrderingPaymentReconcileSummary> {
    return this.reconcileService.reconcile();
  }

  @OnWorkerEvent('ready')
  onReady(): void {
    this.logger.log('[self-ordering-payment-reconcile-processor] worker ready');
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job | undefined, error: Error): void {
    this.logger.error(
      `[self-ordering-payment-reconcile-processor] job failed id=${
        job?.id ?? 'unknown'
      } reason=${error.message}`,
      error.stack,
    );
  }
}
