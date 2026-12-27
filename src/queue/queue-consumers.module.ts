import { Module } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';
// CJS 加载顺序约束：必须最先 import ClubSelfOrderingModule（与 HTTP AppModule 先经 ClubPaymentsModule
// 加载它的顺序一致）。业务内部 order.service / wechat-verify / payment.service / payment.repository
// 存在既有循环引用；若先由下方 constants / scheduler 拉入 payment-reconcile.service，会在 SWC 产物
// 类装饰器求值 design:paramtypes 时触发 ClubSelfOrderingWechatVerifyService 的 TDZ ReferenceError。
import { ClubSelfOrderingModule } from '../purely-club/self-ordering/club-self-ordering.module';
import { QueueModule } from './queue.module';
import { QueueSchedulerService } from './queue-scheduler.service';
import { RetentionCleanupService } from './retention-cleanup.service';
import { SaleOrderItemsArchiveService } from './sale-order-items-archive.service';
import { ClubVoucherOrderExpiryService } from './club-voucher-order-expiry.service';
import { QueueConsumersHealthService } from './queue-consumers-health.service';
import { QUEUE_CONSUMER_PROCESSORS } from './queue-consumers.constants';
import { ClubPaymentCallbackProcessorModule } from '../purely-club/payments/club-payment-callback-processor.module';
import { ClubVoucherRefundReconcileModule } from '../purely-club/voucher-orders/club-voucher-refund-reconcile.module';
import { ClubVoucherPaymentReconcileModule } from '../purely-club/voucher-orders/club-voucher-payment-reconcile.module';
import { ClubScanOrderingModule } from '../purely-club/scan-ordering/club-scan-ordering.module';
import { SpacesModule } from '../purely-profit/operations/spaces/spaces.module';
import { SpaceSessionLivePreviewModule } from '../purely-profit/operations/spaces/space-session-live-preview.module';
import { ScanOrderingModule } from '../purely-profit/operations/scan-ordering/scan-ordering.module';
import { SmsModule } from '../purely-profit/marketing/sms/sms.module';
import { PlatformPaymentReconcileModule } from '../purely-profit/payments/platform-payment-reconcile.module';
import { RedisModule } from '../redis/redis.module';
import { PrismaModule } from '../prisma/prisma.module';

/**
 * 队列消费者专用模块（仅由队列进程 WorkerAppModule 引入，HTTP AppModule 绝不引入）。
 *
 * 装配内容：
 * - 共享队列注册与 BullMQ 连接配置（QueueModule，含 14 个 registerQueue 与根配置）
 * - ClubPaymentCallbackProcessorModule（内含 ClubPaymentCallbackProcessor，本模块不重复声明）
 * - 其余 14 个 @Processor（QUEUE_CONSUMER_PROCESSORS）及仅供它们注入的 3 个业务 Service
 * - QueueSchedulerService：启动时注册 repeatable jobs（仅本进程注册，HTTP 不再重复执行）
 *
 * 不导出任何 @Processor，BullExplorer 扫描容器 providers 恰好创建 15 个 Worker。
 */
@Module({
  imports: [
    DiscoveryModule,
    QueueModule,
    ClubPaymentCallbackProcessorModule,
    ClubVoucherRefundReconcileModule, // ClubVoucherRefundReconcileService（中断退款补偿）
    ClubVoucherPaymentReconcileModule, // ClubVoucherPaymentReconcileService（支付回调缺失补落账）
    ClubScanOrderingModule, // ScanOrderingPaymentReconcileService（扫码点餐支付补落账）
    ClubSelfOrderingModule, // ClubSelfOrderingPaymentReconcileService（自助下单支付补落账）
    SpacesModule, // SpaceSessionAutoCheckoutService（超时空间自动结账）
    SpaceSessionLivePreviewModule, // 空间实时预览发布器
    ScanOrderingModule, // ScanOrderingSessionArchiveService（扫码会话归档）
    SmsModule, // SmsBroadcastRecoveryService / SmsDeliveryReconcileService
    PlatformPaymentReconcileModule, // PlatformPaymentReconcileService（平台收款对账）
    RedisModule, // CachePrewarmCycleService / RedisService
    PrismaModule, // PrismaService（RetentionCleanupService / SaleOrderItemsArchiveService 依赖）
  ],
  providers: [
    ...QUEUE_CONSUMER_PROCESSORS,
    RetentionCleanupService,
    SaleOrderItemsArchiveService,
    ClubVoucherOrderExpiryService,
    QueueSchedulerService,
    QueueConsumersHealthService,
  ],
  exports: [QueueConsumersHealthService],
})
export class QueueConsumersModule {}
