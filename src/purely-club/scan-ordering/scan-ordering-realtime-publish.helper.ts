/**
 * 扫码点餐实时事件发布：把事件以 `{ event, payload }` JSON 发到 Redis 频道，
 * 并在 Redis 抖动时按退避重试，避免 fire-and-forget 下事件永久丢失。
 */
import type { Logger } from '@nestjs/common';
import type { RedisService } from '../../redis/redis.service';
import {
  SCAN_ORDERING_PUBLISH_RETRY_DELAYS_MS,
  SCAN_ORDERING_REALTIME_CHANNEL,
} from './scan-ordering-realtime.shared';
import type { RealtimeEvent } from './scan-ordering-realtime.types';

export interface PublishRealtimeEventParams {
  redisService: RedisService;
  logger: Logger;
  event: RealtimeEvent;
  payload: object;
}

const delay = (ms: number): Promise<void> =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * 发布事件到 Redis 频道。
 *
 * Redis 抖动（连接关闭 / 重连中）时必须重试：`publish` 是 fire-and-forget，
 * 一旦这一次失败，该事件就**永久丢失**——订阅端不会补发，前端会一直停在
 * 事件发生前的状态（真实故障：退款已完成，商家端卡片永久停在「退款中」）。
 * 重试总耗时约 1.4s，远小于一次用户可感知的刷新延迟。
 */
export const publishRealtimeEvent = async (
  params: PublishRealtimeEventParams,
): Promise<void> => {
  const { redisService, logger, event, payload } = params;
  // 高频事件（每单至少一次）：只在 debug 级别输出，避免午高峰刷屏
  if (event === 'order.created') {
    const record = payload as Record<string, unknown>;
    logger.debug(
      `发布 order.created 至 Redis: storeId=${String(record.storeId)}, orderId=${String(record.orderId)}, pid=${process.pid}`,
    );
  }
  const message = JSON.stringify({ event, payload });
  const retryDelays = SCAN_ORDERING_PUBLISH_RETRY_DELAYS_MS;
  let lastError: unknown;
  for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
    try {
      await redisService.publish(SCAN_ORDERING_REALTIME_CHANNEL, message);
      if (attempt > 0) {
        logger.warn(
          `发布扫码点餐实时事件在第 ${attempt} 次重试后成功: event=${event}`,
        );
      }
      return;
    } catch (error: unknown) {
      lastError = error;
      const retryDelay = retryDelays[attempt];
      if (retryDelay === undefined) break;
      await delay(retryDelay);
    }
  }
  logger.error(
    `发布扫码点餐实时事件失败（已重试 ${retryDelays.length} 次，事件丢失，订阅端需靠回源对齐）: ` +
      `event=${event} reason=${
        lastError instanceof Error ? lastError.message : String(lastError)
      }`,
    lastError instanceof Error ? lastError.stack : undefined,
  );
};
