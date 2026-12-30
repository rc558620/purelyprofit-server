import { Injectable, Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { CacheInvalidatorService } from '../../redis/invalidator';
import { ScanOrderingRealtimeService } from '../scan-ordering/scan-ordering-realtime.service';
import type { SelfOrderCreatedPayload } from '../scan-ordering/scan-ordering-realtime.types';
import {
  buildSelfOrderStatusRealtimePayload,
  SELF_ORDER_STATUS_REALTIME_SELECT,
} from './self-order-realtime.shared';
import { loadSelfOrderSpaceLabels } from './self-order-space-label.helper';

/** 支付落账后广播一次取齐的列白名单 */
const SELF_ORDER_NOTIFY_SELECT = {
  ...SELF_ORDER_STATUS_REALTIME_SELECT,
  payableAmount: true,
  remark: true,
  paidAt: true,
  createdAt: true,
  items: {
    select: {
      productName: true,
      quantity: true,
    },
  },
} as const satisfies Prisma.SelfOrderSelect;

type SelfOrderNotifyRow = Prisma.SelfOrderGetPayload<{
  select: typeof SELF_ORDER_NOTIFY_SELECT;
}>;

/** 新单卡片占位 key：同一订单全局只弹一次卡片、播一次语音 */
const CREATED_NOTICE_KEY_PREFIX = 'self-order:created-notified:';
const CREATED_NOTICE_TTL_SECONDS = 24 * 60 * 60;

const buildCreatedPayload = (
  order: SelfOrderNotifyRow,
  spaceName: string,
): SelfOrderCreatedPayload => ({
  storeId: order.storeId,
  orderId: order.id,
  orderNo: order.orderNo,
  sessionId: order.sessionId,
  spaceId: order.spaceId,
  spaceName,
  items: order.items.map((item) => ({
    productName: item.productName,
    quantity: item.quantity,
  })),
  amountFen: order.payableAmount,
  remark: order.remark,
  ...(order.paidAt ? { paidAt: order.paidAt.toISOString() } : {}),
  createdAt: order.createdAt.toISOString(),
});

/**
 * 自助下单实时通知（只在支付成功且商品已写入空间账单、事务提交后调用）。
 * 建单阶段不推送商家：未支付/取消支付的单不会触发弹窗或出现在列表里。
 */
@Injectable()
export class ClubSelfOrderingPaymentNotifierService {
  private readonly logger = new Logger(
    ClubSelfOrderingPaymentNotifierService.name,
  );

  constructor(
    private readonly prisma: PrismaService,
    private readonly realtimeService: ScanOrderingRealtimeService,
    private readonly cacheInvalidatorService: CacheInvalidatorService,
    private readonly redisService: RedisService,
  ) {}

  /** 支付成功入账广播：失效空间读缓存 + 广播 created（SET NX 防重）与 status_changed */
  async broadcastOrderPaid(orderId: number): Promise<void> {
    const order = await this.prisma.selfOrder.findFirst({
      where: { id: orderId, paymentStatus: 'paid', deletedAt: null },
      select: SELF_ORDER_NOTIFY_SELECT,
    });
    if (!order) return;

    await this.invalidateSpacesReadCaches(order.storeId);
    const shouldNotifyCreated = await this.acquireCreatedNoticeLock(
      order.storeId,
      order.orderNo,
    );
    if (shouldNotifyCreated) {
      const labels = await loadSelfOrderSpaceLabels(this.prisma, [
        order.spaceId,
      ]);
      this.realtimeService.publishSelfOrderCreated(
        buildCreatedPayload(order, labels.get(order.spaceId) ?? ''),
      );
    }
    this.realtimeService.publishSelfOrderStatusChanged(
      buildSelfOrderStatusRealtimePayload(order),
    );
  }

  private async acquireCreatedNoticeLock(
    storeId: number,
    orderNo: string,
  ): Promise<boolean> {
    const key = `${CREATED_NOTICE_KEY_PREFIX}${storeId}:${orderNo}`;
    try {
      const result = await this.redisService
        .getClient()
        .set(key, '1', 'EX', CREATED_NOTICE_TTL_SECONDS, 'NX');
      return result === 'OK';
    } catch (error: unknown) {
      this.logger.warn(
        `自助下单新单通知占位失败 key=${key} reason=${
          error instanceof Error ? error.message : 'UnknownError'
        }`,
      );
      return true;
    }
  }

  /** 失效空间读侧缓存（best-effort）：Redis 抖动只告警，不把已成功的入账变成报错 */
  private async invalidateSpacesReadCaches(storeId: number): Promise<void> {
    try {
      await this.cacheInvalidatorService.invalidateSpacesReadCaches(storeId);
    } catch (error: unknown) {
      this.logger.warn(
        `自助下单入账后失效空间读缓存失败 storeId=${storeId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}
