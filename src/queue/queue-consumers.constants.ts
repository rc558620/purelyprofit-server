import type { Type } from '@nestjs/common';
import { CLUB_PAYMENT_CALLBACK_QUEUE_NAME } from '../purely-club/payments/club-payment-callback-queue.constants';
import { CachePrewarmProcessor } from './cache-prewarm.processor';
import { ClubPaymentCallbackProcessor } from './club-payment-callback.processor';
import {
  CLUB_VOUCHER_ORDER_EXPIRY_QUEUE,
  ClubVoucherOrderExpiryProcessor,
} from './club-voucher-order-expiry.processor';
import {
  CLUB_VOUCHER_PAYMENT_RECONCILE_QUEUE,
  ClubVoucherPaymentReconcileProcessor,
} from './club-voucher-payment-reconcile.processor';
import {
  CLUB_VOUCHER_REFUND_RECONCILE_QUEUE,
  ClubVoucherRefundReconcileProcessor,
} from './club-voucher-refund-reconcile.processor';
import {
  PROFIT_PAYMENT_RECONCILE_QUEUE,
  ProfitPaymentReconcileProcessor,
} from './profit-payment-reconcile.processor';
import { RetentionCleanupProcessor } from './retention-cleanup.processor';
import { SaleOrderItemsArchiveProcessor } from './sale-order-items-archive.processor';
import {
  SCAN_ORDERING_PAYMENT_RECONCILE_QUEUE,
  ScanOrderingPaymentReconcileProcessor,
} from './scan-ordering-payment-reconcile.processor';
import { ScanOrderingSessionArchiveProcessor } from './scan-ordering-session-archive.processor';
import {
  SELF_ORDERING_PAYMENT_RECONCILE_QUEUE,
  SelfOrderingPaymentReconcileProcessor,
} from './self-ordering-payment-reconcile.processor';
import { SmsBroadcastRecoveryProcessor } from './sms-broadcast-recovery.processor';
import { SmsDeliveryReconcileProcessor } from './sms-delivery-reconcile.processor';
import { SpaceAutoCheckoutProcessor } from './space-auto-checkout.processor';
import { SpaceLivePreviewProcessor } from './space-live-preview.processor';

/**
 * 由 QueueConsumersModule 直接声明的 14 个 @Processor。
 * 第 15 个 ClubPaymentCallbackProcessor 由 ClubPaymentCallbackProcessorModule 声明，
 * 切勿在 QueueConsumersModule.providers 重复声明造成重复实例化与重复消费。
 */
export const QUEUE_CONSUMER_PROCESSORS: readonly Type[] = [
  CachePrewarmProcessor,
  SpaceAutoCheckoutProcessor,
  SpaceLivePreviewProcessor,
  ScanOrderingSessionArchiveProcessor,
  RetentionCleanupProcessor,
  SaleOrderItemsArchiveProcessor,
  SmsBroadcastRecoveryProcessor,
  SmsDeliveryReconcileProcessor,
  ProfitPaymentReconcileProcessor,
  ClubVoucherOrderExpiryProcessor,
  ClubVoucherRefundReconcileProcessor,
  ClubVoucherPaymentReconcileProcessor,
  ScanOrderingPaymentReconcileProcessor,
  SelfOrderingPaymentReconcileProcessor,
];

/** 队列消费进程必须注册的全部 15 个 @Processor 类（唯一事实来源）。 */
export const ALL_QUEUE_CONSUMER_PROCESSORS: readonly Type[] = [
  ...QUEUE_CONSUMER_PROCESSORS,
  ClubPaymentCallbackProcessor,
];

/**
 * 与上方处理器顺序一一对应的 15 个队列名。
 * 队列名是 Redis 中的真实 key 前缀，必须与 @Processor 参数保持一字不差。
 */
export const EXPECTED_QUEUE_NAMES: readonly string[] = [
  'cache-prewarm',
  'space-auto-checkout',
  'space-live-preview',
  'scan-ordering-session-archive',
  'retention-cleanup',
  'sale-order-items-archive',
  'sms-broadcast-recovery',
  'sms-delivery-reconcile',
  PROFIT_PAYMENT_RECONCILE_QUEUE,
  CLUB_VOUCHER_ORDER_EXPIRY_QUEUE,
  CLUB_VOUCHER_REFUND_RECONCILE_QUEUE,
  CLUB_VOUCHER_PAYMENT_RECONCILE_QUEUE,
  SCAN_ORDERING_PAYMENT_RECONCILE_QUEUE,
  SELF_ORDERING_PAYMENT_RECONCILE_QUEUE,
  CLUB_PAYMENT_CALLBACK_QUEUE_NAME,
];

/** QueueModule 中 BullModule.registerQueue 应保留的 14 个队列名。 */
export const PRODUCER_REGISTER_QUEUE_NAMES: readonly string[] =
  EXPECTED_QUEUE_NAMES.filter(
    (queueName) => queueName !== CLUB_PAYMENT_CALLBACK_QUEUE_NAME,
  );
