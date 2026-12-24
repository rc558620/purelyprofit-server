import type { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { Queue } from 'bullmq';
import type { CachePrewarmJobData } from './cache-prewarm.processor';
import type { RetentionCleanupJobData } from './retention-cleanup.processor';
import type { SaleOrderItemsArchiveJobData } from './sale-order-items-archive.processor';

/**
 * 商家端经营 / 平台侧队列集合
 */
export interface ProfitSchedulerQueues {
  cachePrewarmQueue: Queue<CachePrewarmJobData>;
  spaceAutoCheckoutQueue: Queue<void>;
  spaceLivePreviewQueue: Queue<void>;
  scanOrderingSessionArchiveQueue: Queue<void>;
  retentionCleanupQueue: Queue<RetentionCleanupJobData>;
  saleOrderItemsArchiveQueue: Queue<SaleOrderItemsArchiveJobData>;
  smsBroadcastRecoveryQueue: Queue<void>;
  smsDeliveryReconcileQueue: Queue<void>;
  profitPaymentReconcileQueue: Queue<void>;
}

/**
 * 顺序注册商家端经营 / 平台侧全部定时任务
 */
export async function registerProfitSchedulerJobs(
  configService: ConfigService,
  logger: Logger,
  queues: ProfitSchedulerQueues,
): Promise<void> {
  const {
    cachePrewarmQueue,
    spaceAutoCheckoutQueue,
    spaceLivePreviewQueue,
    scanOrderingSessionArchiveQueue,
    retentionCleanupQueue,
    saleOrderItemsArchiveQueue,
    smsBroadcastRecoveryQueue,
    smsDeliveryReconcileQueue,
    profitPaymentReconcileQueue,
  } = queues;

  await registerCachePrewarmJob(configService, logger, cachePrewarmQueue);
  await registerSpaceAutoCheckoutJob(
    configService,
    logger,
    spaceAutoCheckoutQueue,
  );
  await registerSpaceLivePreviewJob(
    configService,
    logger,
    spaceLivePreviewQueue,
  );
  await registerScanOrderingSessionArchiveJob(
    logger,
    scanOrderingSessionArchiveQueue,
  );
  await registerRetentionCleanupJobs(logger, retentionCleanupQueue);
  await registerSaleOrderItemsArchiveJob(
    configService,
    logger,
    saleOrderItemsArchiveQueue,
  );
  await registerSmsBroadcastRecoveryJob(
    configService,
    logger,
    smsBroadcastRecoveryQueue,
  );
  await registerSmsDeliveryReconcileJob(
    configService,
    logger,
    smsDeliveryReconcileQueue,
  );
  await registerProfitPaymentReconcileJob(
    configService,
    logger,
    profitPaymentReconcileQueue,
  );
}

/**
 * 注册缓存预热定时任务
 *
 * 调度模式：每 15s 执行一次（可通过配置调整）
 */
async function registerCachePrewarmJob(
  configService: ConfigService,
  logger: Logger,
  queue: Queue<CachePrewarmJobData>,
): Promise<void> {
  const enabled = configService.get<boolean>('app.cachePrewarmEnabled') ?? true;

  if (!enabled) {
    logger.log('[queue-scheduler] cache-prewarm disabled');
    return;
  }

  const intervalMs =
    configService.get<number>('app.cachePrewarmIntervalMs') ?? 15_000;
  const batchSize =
    configService.get<number>('app.cachePrewarmBatchSize') ?? 30;
  const concurrency = Math.max(
    1,
    configService.get<number>('app.cachePrewarmConcurrency') ?? 4,
  );
  const logEnabled =
    configService.get<boolean>('app.cachePrewarmLogEnabled') ?? true;
  const logSampleEvery = Math.max(
    1,
    configService.get<number>('app.cachePrewarmLogSampleEvery') ?? 20,
  );
  const slowCycleThresholdMs =
    configService.get<number>('app.cachePrewarmSlowCycleThresholdMs') ?? 1_500;

  await queue.add(
    'cycle',
    {
      batchSize,
      concurrency,
      logEnabled,
      logSampleEvery,
      slowCycleThresholdMs,
    },
    {
      repeat: {
        every: intervalMs,
      },
      jobId: 'cache-prewarm-cycle', // 固定 jobId，防止重复注册
    },
  );

  logger.log(
    `[queue-scheduler] cache-prewarm registered intervalMs=${intervalMs}`,
  );
}

/**
 * 注册空间自动结账定时任务
 *
 * 调度模式：每 60s 执行一次（可通过配置调整）
 */
export async function registerSpaceAutoCheckoutJob(
  configService: ConfigService,
  logger: Logger,
  queue: Queue<void>,
): Promise<void> {
  const enabled =
    configService.get<boolean>('app.spaceAutoCheckoutEnabled') ?? true;

  if (!enabled) {
    logger.log('[queue-scheduler] space-auto-checkout disabled');
    return;
  }

  const intervalMs =
    configService.get<number>('app.spaceAutoCheckoutIntervalMs') ?? 60_000;

  await queue.add('scan', undefined, {
    repeat: {
      every: intervalMs,
    },
    jobId: 'space-auto-checkout-scan', // 固定 jobId，防止重复注册
  });

  logger.log(
    `[queue-scheduler] space-auto-checkout registered intervalMs=${intervalMs}`,
  );
}

/**
 * 注册空间会话实时金额预览定时广播任务。
 *
 * 调度模式：可配置周期（默认 30s，最小 10s），提高时间推进金额的及时性；
 * 无变化时依赖 Redis 签名去重不重复推送，且有在线门店过滤与单轮时间预算。
 * 任务由 BullMQ 单 worker 消费 + 发布器全局 Redis 锁，避免多实例重复广播。
 */
export async function registerSpaceLivePreviewJob(
  configService: ConfigService,
  logger: Logger,
  queue: Queue<void>,
): Promise<void> {
  const enabled =
    configService.get<boolean>('app.spaceLivePreviewEnabled') ?? true;

  if (!enabled) {
    logger.log('[queue-scheduler] space-live-preview disabled');
    return;
  }

  const configuredIntervalMs =
    configService.get<number>('app.spaceLivePreviewIntervalMs') ?? 30_000;
  const intervalMs = Math.max(10_000, configuredIntervalMs);

  // 兼容清理历史 repeatable job（如旧 cron `* * * * *` 或旧周期），避免重复触发
  try {
    const legacyJobs = await queue.getRepeatableJobs();
    for (const job of legacyJobs) {
      if (job.id === 'space-live-preview-tick') {
        await queue.removeRepeatableByKey(job.key);
      }
    }
  } catch (error) {
    logger.warn(
      `[queue-scheduler] space-live-preview cleanup legacy repeatable failed reason=${
        error instanceof Error ? error.name : 'UnknownError'
      }`,
    );
  }

  await queue.add('tick', undefined, {
    repeat: { every: intervalMs },
    jobId: 'space-live-preview-tick',
  });

  logger.log(
    `[queue-scheduler] space-live-preview registered intervalMs=${intervalMs}`,
  );
}

/** 注册扫码点餐会话归档定时任务（每 5min） */
export async function registerScanOrderingSessionArchiveJob(
  logger: Logger,
  queue: Queue<void>,
): Promise<void> {
  await queue.add('scan', undefined, {
    repeat: { every: 5 * 60_000 },
    jobId: 'scan-ordering-session-archive-scan',
  });
  logger.log(
    '[queue-scheduler] scan-ordering-session-archive registered intervalMs=300000',
  );
}

/**
 * 注册无界增长表保留期清理定时任务
 *
 * - idempotency_records：每 6h 执行一次，保留 7 天
 * - audit_logs：每 24h 执行一次，保留 90 天，分批 DELETE
 */
export async function registerRetentionCleanupJobs(
  logger: Logger,
  queue: Queue<RetentionCleanupJobData>,
): Promise<void> {
  // idempotency_records 清理：每 6h
  await queue.add(
    'cleanup',
    { taskType: 'idempotency' },
    {
      repeat: { every: 6 * 60 * 60_000 },
      jobId: 'retention-cleanup-idempotency',
    },
  );
  logger.log(
    '[queue-scheduler] retention-cleanup idempotency registered intervalMs=21600000',
  );

  // audit_logs 清理：每 24h
  await queue.add(
    'cleanup',
    { taskType: 'audit_logs' },
    {
      repeat: { every: 24 * 60 * 60_000 },
      jobId: 'retention-cleanup-audit-logs',
    },
  );
  logger.log(
    '[queue-scheduler] retention-cleanup audit_logs registered intervalMs=86400000',
  );
}

/**
 * 注册 sale_order_items 归档定时任务
 *
 * 每 24h 执行一次，将超过保留窗口（默认 180 天）的冷数据
 * 迁移到 sale_order_items_archive 表。
 */
export async function registerSaleOrderItemsArchiveJob(
  configService: ConfigService,
  logger: Logger,
  queue: Queue<SaleOrderItemsArchiveJobData>,
): Promise<void> {
  const enabled =
    configService.get<boolean>('app.archiveSaleOrderItemsEnabled') ?? true;

  if (!enabled) {
    logger.log('[queue-scheduler] sale-order-items-archive disabled');
    return;
  }

  const intervalMs =
    configService.get<number>('app.archiveSaleOrderItemsIntervalMs') ??
    86_400_000;

  await queue.add(
    'archive',
    { taskType: 'archive' },
    {
      repeat: { every: intervalMs },
      jobId: 'sale-order-items-archive-cycle',
    },
  );
  logger.log(
    `[queue-scheduler] sale-order-items-archive registered intervalMs=${intervalMs}`,
  );
}

/**
 * 注册群发短信派发补偿定时任务
 *
 * 群发是「先扣费后派发」，派发在事务之外执行，进程崩溃会让任务卡在
 * `sending`（钱扣了、短信没发、没有终态）。这个任务负责把它们捞出来补发
 * 或判死，周期取 60s：与「卡死判定阈值」同量级，保证事故在 1~2 分钟内自愈。
 */
export async function registerSmsBroadcastRecoveryJob(
  configService: ConfigService,
  logger: Logger,
  queue: Queue<void>,
): Promise<void> {
  const intervalMs =
    configService.get<number>('app.smsBroadcastRecoveryIntervalMs') ?? 60_000;

  await queue.add('scan', undefined, {
    repeat: { every: intervalMs },
    jobId: 'sms-broadcast-recovery-scan', // 固定 jobId，防止重复注册
  });

  logger.log(
    `[queue-scheduler] sms-broadcast-recovery registered intervalMs=${intervalMs}`,
  );
}

/**
 * 注册送达回执兜底定时任务（天级）
 *
 * 腾讯云回执推送可能丢失，丢了那条短信就永远不知道送达没有、
 * 该退的钱也退不回去。这里每天主动向通道拉一次缺失的回执。
 *
 * 周期 24h：回执兜底本身有 72 小时等待窗口（不急），且要省着用通道配额。
 * 出问题可通过 `app.smsDeliveryReconcileEnabled=false` 单独关停，
 * 不影响群发主链路与分钟级的派发补偿。
 */
export async function registerSmsDeliveryReconcileJob(
  configService: ConfigService,
  logger: Logger,
  queue: Queue<void>,
): Promise<void> {
  const enabled =
    configService.get<boolean>('app.smsDeliveryReconcileEnabled') ?? true;

  if (!enabled) {
    logger.log('[queue-scheduler] sms-delivery-reconcile disabled');
    return;
  }

  const intervalMs =
    configService.get<number>('app.smsDeliveryReconcileIntervalMs') ??
    86_400_000;

  await queue.add('reconcile', undefined, {
    repeat: { every: intervalMs },
    jobId: 'sms-delivery-reconcile-cycle',
  });

  logger.log(
    `[queue-scheduler] sms-delivery-reconcile registered intervalMs=${intervalMs}`,
  );
}

/**
 * 注册平台收款对账定时任务（默认 30 分钟）
 *
 * 平台收款此前只靠微信回调入账：回调一丢（隧道地址变更 / 进程重启 /
 * 网络抖动）订单就永久停在 pending，表现为「用户已付款、会员没开通」。
 * 这个任务逐笔向微信主动查单，确认已支付就走回调同款入口补入账。
 *
 * 周期取 30 分钟：远大于支付单 15 分钟有效期，保证「确认未支付 → 关单」
 * 只在订单真正过期后执行，同时把丢失回调的自愈延迟控制在半小时内。
 *
 * 除周期任务外额外投一个**启动即跑**的一次性任务：进程重启后
 * 不必等满一个周期，积压的挂起单能在启动后立刻自愈。
 *
 * 出问题可通过 `PROFIT_PAYMENT_RECONCILE_ENABLED=false` 单独关停，
 * 不影响支付主链路与回调入账。
 */
export async function registerProfitPaymentReconcileJob(
  configService: ConfigService,
  logger: Logger,
  queue: Queue<void>,
): Promise<void> {
  const enabled =
    configService.get<boolean>('app.platformPaymentReconcileEnabled') ?? true;

  if (!enabled) {
    logger.log('[queue-scheduler] profit-payment-reconcile disabled');
    return;
  }

  const intervalMs =
    configService.get<number>('app.platformPaymentReconcileIntervalMs') ??
    1_800_000;

  await queue.add('reconcile', undefined, {
    repeat: { every: intervalMs },
    jobId: 'profit-payment-reconcile-cycle', // 固定 jobId，防止重复注册
  });

  // 启动即跑一轮：与周期任务用不同 jobId，避免互相覆盖
  await queue.add('reconcile', undefined, {
    jobId: 'profit-payment-reconcile-startup',
    removeOnComplete: true,
  });

  logger.log(
    `[queue-scheduler] profit-payment-reconcile registered intervalMs=${intervalMs}`,
  );
}
