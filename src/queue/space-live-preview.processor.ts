import { Processor, WorkerHost, OnWorkerEvent } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Job } from 'bullmq';
import { SpaceSessionLivePreviewPublisherService } from '../purely-profit/operations/spaces/space-session-live-preview-publisher.service';

/** 默认调度周期（毫秒）：与配置 app.spaceLivePreviewIntervalMs 保持一致 */
const DEFAULT_INTERVAL_MS = 30_000;
/** 单轮时间预算上限（毫秒） */
const MAX_TICK_BUDGET_MS = 45_000;
/** 单轮时间预算下限（毫秒）：给单轮至少留出处理窗口 */
const MIN_TICK_BUDGET_MS = 5_000;
/** 预算相对调度周期的余量（毫秒）：保证本轮在下一轮开始前收尾 */
const BUDGET_MARGIN_MS = 5_000;

/**
 * 空间会话实时金额预览定时广播任务。
 *
 * - 由 BullMQ 按配置周期（默认 30s）触发，提高时间推进金额的及时性；
 * - 单 worker 单并发 + 发布器内部全局 Redis 锁，多实例部署不会重复广播；
 * - 单轮预算与锁 TTL 随调度周期动态推导，避免长轮次拖垮下一周期；
 * - 仅对展示字段有变化的活跃套餐会话推送，且只发往会话所属门店 room。
 */
@Processor('space-live-preview', {
  concurrency: 1,
})
export class SpaceLivePreviewProcessor extends WorkerHost {
  private readonly logger = new Logger(SpaceLivePreviewProcessor.name);

  constructor(
    private readonly livePreviewPublisher: SpaceSessionLivePreviewPublisherService,
    private readonly configService: ConfigService,
  ) {
    super();
  }

  async process(_job: Job<void, number, string>): Promise<number> {
    void _job;
    const startedAt = Date.now();
    try {
      const intervalMs = Math.max(
        10_000,
        this.configService.get<number>('app.spaceLivePreviewIntervalMs') ??
          DEFAULT_INTERVAL_MS,
      );
      const budgetMs = Math.max(
        MIN_TICK_BUDGET_MS,
        Math.min(MAX_TICK_BUDGET_MS, intervalMs - BUDGET_MARGIN_MS),
      );
      const lockTtlSeconds = Math.max(20, Math.ceil(intervalMs / 1000) * 2);
      const publishedCount =
        await this.livePreviewPublisher.publishActiveSessionLivePreviews(
          Date.now(),
          { budgetMs, lockTtlSeconds },
        );
      if (publishedCount > 0) {
        this.logger.log(
          `[space-live-preview-processor] published=${publishedCount} durationMs=${
            Date.now() - startedAt
          }`,
        );
      }
      return publishedCount;
    } catch (error) {
      this.logger.error(
        `[space-live-preview-processor] failed durationMs=${
          Date.now() - startedAt
        } reason=${error instanceof Error ? error.name : 'UnknownError'}`,
        error instanceof Error ? error.stack : undefined,
      );
      throw error;
    }
  }

  @OnWorkerEvent('ready')
  onReady(): void {
    this.logger.log('[space-live-preview-processor] worker ready');
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job | undefined, error: Error): void {
    this.logger.error(
      `[space-live-preview-processor] job failed id=${job?.id ?? 'unknown'} reason=${error.message}`,
      error.stack,
    );
  }
}
