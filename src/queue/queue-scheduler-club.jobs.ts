import type { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { Queue } from 'bullmq';

/**
 * C 端会员与支付补偿队列集合
 */
export interface ClubSchedulerQueues {
  clubVoucherOrderExpiryQueue: Queue<void>;
  clubVoucherRefundReconcileQueue: Queue<void>;
  clubVoucherPaymentReconcileQueue: Queue<void>;
  scanOrderingPaymentReconcileQueue: Queue<void>;
  selfOrderingPaymentReconcileQueue: Queue<void>;
}

/**
 * 顺序注册 C 端会员与支付补偿全部定时任务
 */
export async function registerClubSchedulerJobs(
  configService: ConfigService,
  logger: Logger,
  queues: ClubSchedulerQueues,
): Promise<void> {
  const {
    clubVoucherOrderExpiryQueue,
    clubVoucherRefundReconcileQueue,
    clubVoucherPaymentReconcileQueue,
    scanOrderingPaymentReconcileQueue,
    selfOrderingPaymentReconcileQueue,
  } = queues;

  await registerClubVoucherOrderExpiryJob(
    configService,
    logger,
    clubVoucherOrderExpiryQueue,
  );
  await registerClubVoucherRefundReconcileJob(
    configService,
    logger,
    clubVoucherRefundReconcileQueue,
  );
  await registerClubVoucherPaymentReconcileJob(
    configService,
    logger,
    clubVoucherPaymentReconcileQueue,
  );
  await registerScanOrderingPaymentReconcileJob(
    configService,
    logger,
    scanOrderingPaymentReconcileQueue,
  );
  await registerSelfOrderingPaymentReconcileJob(
    configService,
    logger,
    selfOrderingPaymentReconcileQueue,
  );
}

/**
 * 注册团购券订单过期翻转定时任务。
 *
 * 该任务替代原先挂在 C 端列表 / 详情读接口里的懒过期写：
 * 读接口只按 expiresAt 派生展示态，DB 状态由本任务收敛。
 */
async function registerClubVoucherOrderExpiryJob(
  configService: ConfigService,
  logger: Logger,
  queue: Queue<void>,
): Promise<void> {
  const enabled =
    configService.get<boolean>('app.clubVoucherOrderExpiryEnabled') ?? true;

  if (!enabled) {
    logger.log('[queue-scheduler] club-voucher-order-expiry disabled');
    return;
  }

  const intervalMs =
    configService.get<number>('app.clubVoucherOrderExpiryIntervalMs') ??
    300_000;

  await queue.add('expire', undefined, {
    repeat: { every: intervalMs },
    jobId: 'club-voucher-order-expiry-cycle', // 固定 jobId，防止重复注册
  });

  logger.log(
    `[queue-scheduler] club-voucher-order-expiry registered intervalMs=${intervalMs}`,
  );
}

/**
 * 注册团购券中断退款补偿定时任务。
 *
 * 退款断在「占位已写、终态未落」时订单永久 pending，商家端一直显示待接单，
 * 而券又被 refund_no 与开台/核销互斥。周期取 30 秒：扫描是纯索引查询，只有残留订单才会调微信查单，
 * 把「钱已到账、页面还是待接单」的窗口压到半分钟内。
 *
 * 除周期任务外额外投一个**启动即跑**的一次性任务：进程重启后积压的中间态
 * 不必等满一个周期。出问题可用 `CLUB_VOUCHER_REFUND_RECONCILE_ENABLED=false` 单独关停。
 */
export async function registerClubVoucherRefundReconcileJob(
  configService: ConfigService,
  logger: Logger,
  queue: Queue<void>,
): Promise<void> {
  const enabled =
    configService.get<boolean>('app.clubVoucherRefundReconcileEnabled') ?? true;

  if (!enabled) {
    logger.log('[queue-scheduler] club-voucher-refund-reconcile disabled');
    return;
  }

  const intervalMs =
    configService.get<number>('app.clubVoucherRefundReconcileIntervalMs') ??
    30_000;

  await queue.add('reconcile', undefined, {
    repeat: { every: intervalMs },
    jobId: 'club-voucher-refund-reconcile-cycle', // 固定 jobId，防止重复注册
  });

  // 启动即跑一轮：与周期任务用不同 jobId，避免互相覆盖
  await queue.add('reconcile', undefined, {
    jobId: 'club-voucher-refund-reconcile-startup',
    removeOnComplete: true,
  });

  logger.log(
    `[queue-scheduler] club-voucher-refund-reconcile registered intervalMs=${intervalMs}`,
  );
}

/**
 * 注册团购券未支付订单补偿。
 *
 * 微信支付回调不可达时（隧道挂掉 / 重投耗尽），此前只能等用户点「返回商家」
 * 触发 C 端查单才落账 —— 商家端订单就「迟一步」出现。这里由服务端主动查单，
 * 支付成功即落账并广播，不再依赖用户操作。
 *
 * 周期 15 秒：未支付草稿在窗口内才会被核对，且有订单级 30 秒节流，
 * 正常情况下每轮只有个位数订单会真正请求微信。
 * 启动即跑一轮，重启后积压的「已扣款未落账」不必等周期。
 */
export async function registerClubVoucherPaymentReconcileJob(
  configService: ConfigService,
  logger: Logger,
  queue: Queue<void>,
): Promise<void> {
  const enabled =
    configService.get<boolean>('app.clubVoucherPaymentReconcileEnabled') ??
    true;

  if (!enabled) {
    logger.log('[queue-scheduler] club-voucher-payment-reconcile disabled');
    return;
  }

  const intervalMs =
    configService.get<number>('app.clubVoucherPaymentReconcileIntervalMs') ??
    15_000;

  await queue.add('reconcile', undefined, {
    repeat: { every: intervalMs },
    jobId: 'club-voucher-payment-reconcile-cycle',
  });

  await queue.add('reconcile', undefined, {
    jobId: 'club-voucher-payment-reconcile-startup',
    removeOnComplete: true,
  });

  logger.log(
    `[queue-scheduler] club-voucher-payment-reconcile registered intervalMs=${intervalMs}`,
  );
}

/**
 * 注册扫码点餐未支付订单补偿。
 *
 * 微信支付回调不可达时（隧道挂掉 / 重投耗尽），此前只能等顾客点「返回商家」
 * 触发 C 端查单才落账 —— 商家端的新订单通知就「迟一步」出现。这里由服务端
 * 主动查单，支付成功即落账并广播 `order.created`，不再依赖顾客操作。
 *
 * 周期 10 秒：只有窗口内（默认 30 分钟）仍有在途微信支付尝试的未支付单会被核对，
 * 且每单有 20 秒节流，正常情况每轮真正请求微信的订单数极少。
 * 启动即跑一轮，重启后积压的「已扣款未落账」不必等周期。
 */
export async function registerScanOrderingPaymentReconcileJob(
  configService: ConfigService,
  logger: Logger,
  queue: Queue<void>,
): Promise<void> {
  const enabled =
    configService.get<boolean>('app.scanOrderingPaymentReconcileEnabled') ??
    true;

  if (!enabled) {
    logger.log('[queue-scheduler] scan-ordering-payment-reconcile disabled');
    return;
  }

  const intervalMs =
    configService.get<number>('app.scanOrderingPaymentReconcileIntervalMs') ??
    10_000;

  await queue.add('reconcile', undefined, {
    repeat: { every: intervalMs },
    jobId: 'scan-ordering-payment-reconcile-cycle',
  });

  await queue.add('reconcile', undefined, {
    jobId: 'scan-ordering-payment-reconcile-startup',
    removeOnComplete: true,
  });

  logger.log(
    `[queue-scheduler] scan-ordering-payment-reconcile registered intervalMs=${intervalMs}`,
  );
}

/**
 * 注册自助下单未支付订单补偿。
 *
 * 与扫码点餐同一套口径：微信回调不可达时，此前只能等顾客点「返回商家」
 * 触发 C 端查单才落账 —— 商家端收不到加单通知，空间会话账单也少算金额。
 * 这里由服务端主动查单，支付成功即落账并广播 created / status_changed。
 *
 * 周期 10 秒：只有窗口内（默认 30 分钟）仍有在途微信支付尝试的未支付单会被核对，
 * 且每单有 20 秒节流。启动即跑一轮，重启后积压的不必等周期。
 */
export async function registerSelfOrderingPaymentReconcileJob(
  configService: ConfigService,
  logger: Logger,
  queue: Queue<void>,
): Promise<void> {
  const enabled =
    configService.get<boolean>('app.selfOrderingPaymentReconcileEnabled') ??
    true;

  if (!enabled) {
    logger.log('[queue-scheduler] self-ordering-payment-reconcile disabled');
    return;
  }

  const intervalMs =
    configService.get<number>('app.selfOrderingPaymentReconcileIntervalMs') ??
    10_000;

  await queue.add('reconcile', undefined, {
    repeat: { every: intervalMs },
    jobId: 'self-ordering-payment-reconcile-cycle',
  });

  await queue.add('reconcile', undefined, {
    jobId: 'self-ordering-payment-reconcile-startup',
    removeOnComplete: true,
  });

  logger.log(
    `[queue-scheduler] self-ordering-payment-reconcile registered intervalMs=${intervalMs}`,
  );
}
