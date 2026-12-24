import { Global, Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import { createBullMqConnection } from './queue-bullmq.config';
import { CachePrewarmProcessor } from './cache-prewarm.processor';
import { SpaceAutoCheckoutProcessor } from './space-auto-checkout.processor';
import { SpaceLivePreviewProcessor } from './space-live-preview.processor';
import { SpaceSessionLivePreviewModule } from '../purely-profit/operations/spaces/space-session-live-preview.module';
import { QueueSchedulerService } from './queue-scheduler.service';
import { RedisModule } from '../redis/redis.module';
import { SpacesModule } from '../purely-profit/operations/spaces/spaces.module';
import { ScanOrderingModule } from '../purely-profit/operations/scan-ordering/scan-ordering.module';
import { ScanOrderingSessionArchiveProcessor } from './scan-ordering-session-archive.processor';
import { RetentionCleanupProcessor } from './retention-cleanup.processor';
import { RetentionCleanupService } from './retention-cleanup.service';
import { SaleOrderItemsArchiveProcessor } from './sale-order-items-archive.processor';
import { SaleOrderItemsArchiveService } from './sale-order-items-archive.service';
import { SmsBroadcastRecoveryProcessor } from './sms-broadcast-recovery.processor';
import { SmsDeliveryReconcileProcessor } from './sms-delivery-reconcile.processor';
import { ProfitPaymentReconcileProcessor } from './profit-payment-reconcile.processor';
import {
  CLUB_VOUCHER_ORDER_EXPIRY_QUEUE,
  ClubVoucherOrderExpiryProcessor,
} from './club-voucher-order-expiry.processor';
import { ClubVoucherOrderExpiryService } from './club-voucher-order-expiry.service';
import {
  CLUB_VOUCHER_REFUND_RECONCILE_QUEUE,
  ClubVoucherRefundReconcileProcessor,
} from './club-voucher-refund-reconcile.processor';
import { ClubVoucherRefundReconcileModule } from '../purely-club/voucher-orders/club-voucher-refund-reconcile.module';
import {
  CLUB_VOUCHER_PAYMENT_RECONCILE_QUEUE,
  ClubVoucherPaymentReconcileProcessor,
} from './club-voucher-payment-reconcile.processor';
import { ClubVoucherPaymentReconcileModule } from '../purely-club/voucher-orders/club-voucher-payment-reconcile.module';
import {
  SCAN_ORDERING_PAYMENT_RECONCILE_QUEUE,
  ScanOrderingPaymentReconcileProcessor,
} from './scan-ordering-payment-reconcile.processor';
// 补偿服务由 club 扫码点餐模块提供（与 C 端支付共用一个 provider 实例）
import { ClubScanOrderingModule } from '../purely-club/scan-ordering/club-scan-ordering.module';
import {
  SELF_ORDERING_PAYMENT_RECONCILE_QUEUE,
  SelfOrderingPaymentReconcileProcessor,
} from './self-ordering-payment-reconcile.processor';
import { ClubSelfOrderingModule } from '../purely-club/self-ordering/club-self-ordering.module';
import { ClubPaymentCallbackQueueModule } from '../purely-club/payments/club-payment-callback-queue.module';
import { ClubPaymentCallbackProcessorModule } from '../purely-club/payments/club-payment-callback-processor.module';
import { PrismaModule } from '../prisma/prisma.module';
import { SmsModule } from '../purely-profit/marketing/sms/sms.module';
import { PlatformPaymentReconcileModule } from '../purely-profit/payments/platform-payment-reconcile.module';

/**
 * 消息队列模块
 *
 * 功能：
 * - 基于 BullMQ + Redis 提供异步任务调度能力
 * - 支持定时任务、延时任务、优先级队列、重试与超时策略
 * - 替代原有 setInterval 轮询模式，提升多 worker 环境下的任务调度可靠性
 *
 * 当前队列：
 * - `cache-prewarm`：定时预热首页、经营分析等热点缓存（每 15s）
 * - `space-auto-checkout`：定时扫描并自动结账超时空间会话（每 60s）
 * - `scan-ordering-session-archive`：定时归档过期扫码会话（每 5min）
 * - `retention-cleanup`：定时清理无界增长表（idempotency 每 6h / audit_logs 每 24h）
 * - `sale-order-items-archive`：定时归档 sale_order_items 冷数据到归档表（每 24h）
 * - `club-payment-callback`：异步处理微信支付成功回调
 * - `sms-broadcast-recovery`：定时补发卡在 sending 的群发短信任务（每 60s）
 * - `sms-delivery-reconcile`：定时补拉丢失的送达回执并退费（每 24h）
 * - `profit-payment-reconcile`：定时主动查单补入账平台收款丢失的支付回调（每 30min）
 * - `club-voucher-order-expiry`：定时翻转 C 端已过期团购券订单状态（每 5min）
 * - `club-voucher-refund-reconcile`：定时收敛「占位已写、终态未落」的中断退款（每 30s）
 * - `club-voucher-payment-reconcile`：定时主动查单补落账团购券未支付订单（每 15s）
 * - `scan-ordering-payment-reconcile`：定时主动查单补落账扫码点餐未支付订单（每 10s）
 * - `self-ordering-payment-reconcile`：定时主动查单补落账自助下单未支付订单（每 10s）
 */
@Global()
@Module({
  imports: [
    BullModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => {
        const connection = createBullMqConnection(configService);

        return {
          connection,
          defaultJobOptions: {
            // 默认任务选项：失败后不自动重试（定时任务等下一周期即可）
            attempts: 1,
            // 任务超时：防止单任务无限占用 worker
            timeout: 60_000, // 60s
            // 完成后保留 1 天，便于排查
            removeOnComplete: {
              age: 86400, // 1 day
              count: 100, // 最多保留 100 个
            },
            // 失败后保留 7 天，便于排查
            removeOnFail: {
              age: 604800, // 7 days
              count: 500, // 最多保留 500 个
            },
          },
        };
      },
    }),
    BullModule.registerQueue(
      {
        name: 'cache-prewarm',
      },
      {
        name: 'space-auto-checkout',
      },
      {
        name: 'space-live-preview',
      },
      {
        name: 'scan-ordering-session-archive',
      },
      {
        name: 'retention-cleanup',
      },
      {
        name: 'sale-order-items-archive',
      },
      {
        name: 'sms-broadcast-recovery',
      },
      {
        name: 'sms-delivery-reconcile',
      },
      {
        name: 'profit-payment-reconcile',
      },
      {
        name: CLUB_VOUCHER_ORDER_EXPIRY_QUEUE,
      },
      {
        name: CLUB_VOUCHER_REFUND_RECONCILE_QUEUE,
      },
      {
        name: CLUB_VOUCHER_PAYMENT_RECONCILE_QUEUE,
      },
      {
        name: SCAN_ORDERING_PAYMENT_RECONCILE_QUEUE,
      },
      {
        name: SELF_ORDERING_PAYMENT_RECONCILE_QUEUE,
      },
    ),
    ClubPaymentCallbackQueueModule,
    // 回调 worker 的装配模块：只注册队列不 import 本模块，等于没有消费者
    ClubPaymentCallbackProcessorModule,
    ClubVoucherRefundReconcileModule, // 提供 ClubVoucherRefundReconcileService（中断退款补偿）
    ClubVoucherPaymentReconcileModule, // 提供 ClubVoucherPaymentReconcileService（支付回调缺失补落账）
    ClubScanOrderingModule, // 提供 ScanOrderingPaymentReconcileService（扫码点餐支付回调缺失补落账）
    ClubSelfOrderingModule, // 提供 ClubSelfOrderingPaymentReconcileService（自助下单支付回调缺失补落账）
    RedisModule, // 提供 CachePrewarmCycleService
    SpacesModule, // 提供 SpaceSessionAutoCheckoutService
    SpaceSessionLivePreviewModule, // 提供空间实时预览发布器
    ScanOrderingModule,
    PrismaModule, // 提供 PrismaService（RetentionCleanupService / SaleOrderItemsArchiveService 依赖）
    SmsModule, // 提供 SmsBroadcastRecoveryService（群发派发补偿）
    PlatformPaymentReconcileModule, // 提供 PlatformPaymentReconcileService（平台收款对账）
  ],
  providers: [
    CachePrewarmProcessor,
    SpaceAutoCheckoutProcessor,
    SpaceLivePreviewProcessor,
    ScanOrderingSessionArchiveProcessor,
    RetentionCleanupProcessor,
    RetentionCleanupService,
    SaleOrderItemsArchiveProcessor,
    SaleOrderItemsArchiveService,
    SmsBroadcastRecoveryProcessor,
    SmsDeliveryReconcileProcessor,
    ProfitPaymentReconcileProcessor,
    ClubVoucherOrderExpiryProcessor,
    ClubVoucherOrderExpiryService,
    ClubVoucherRefundReconcileProcessor,
    ClubVoucherPaymentReconcileProcessor,
    ScanOrderingPaymentReconcileProcessor,
    SelfOrderingPaymentReconcileProcessor,
    QueueSchedulerService,
  ],
  exports: [],
})
export class QueueModule {}
