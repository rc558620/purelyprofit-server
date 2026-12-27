import { Global, Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import { createBullMqConnection } from './queue-bullmq.config';
import { RedisModule } from '../redis/redis.module';
import { CLUB_VOUCHER_ORDER_EXPIRY_QUEUE } from './club-voucher-order-expiry.processor';
import { CLUB_VOUCHER_REFUND_RECONCILE_QUEUE } from './club-voucher-refund-reconcile.processor';
import { CLUB_VOUCHER_PAYMENT_RECONCILE_QUEUE } from './club-voucher-payment-reconcile.processor';
import { ClubPaymentCallbackQueueModule } from '../purely-club/payments/club-payment-callback-queue.module';
import { PrismaModule } from '../prisma/prisma.module';
import { SCAN_ORDERING_PAYMENT_RECONCILE_QUEUE } from './scan-ordering-payment-reconcile.processor';
import { SELF_ORDERING_PAYMENT_RECONCILE_QUEUE } from './self-ordering-payment-reconcile.processor';

/**
 * 消息队列共享注册模块（纯生产者 / 队列注册）。
 *
 * 职责边界：
 * - 仅保留 BullMQ 根连接配置、15 个队列注册（本模块 14 个 registerQueue +
 *   ClubPaymentCallbackQueueModule）与 Redis / Prisma 基础设施，供 HTTP 进程
 *   生产者入队（@InjectQueue）与队列消费者进程共享队列配置。
 * - 不再声明任何 @Processor 或 QueueSchedulerService：
 *   消费者与定时调度统一由 `QueueConsumersModule` 装配，并仅在独立队列进程
 *   （`worker-main.ts` → `WorkerAppModule`）中启动，避免后台重活与 HTTP 请求抢占
 *   同一批事件循环、堆内存与 Prisma 连接池。
 *
 * 队列清单：
 * - `cache-prewarm`：定时预热首页、经营分析等热点缓存（每 15s）
 * - `space-auto-checkout`：定时扫描并自动结账超时空间会话（每 60s）
 * - `space-live-preview`：空间会话实时金额预览推送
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
    RedisModule,
    PrismaModule,
  ],
  providers: [],
  // 导出 BullModule 动态模块的队列 provider，供直接 import QueueModule 的消费者模块注入队列
  exports: [BullModule],
})
export class QueueModule {}
