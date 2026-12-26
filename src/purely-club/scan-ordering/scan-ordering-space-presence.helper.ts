/**
 * 空间门店房间在线订阅态（Redis ZSET + TTL）读写 helper。
 * 从 ScanOrderingRealtimeService 拆出，避免服务文件超过 400 行。
 */
import type { Logger } from '@nestjs/common';
import type { RedisService } from '../../redis/redis.service';
import { buildSpaceStorePresenceKey } from '../../redis/cache-keys';
import {
  buildSpaceStorePresenceMember,
  SPACE_STORE_PRESENCE_TTL_SECONDS,
} from './scan-ordering-realtime.shared';

/** 记录某连接的空间管理门店房间在线态；写入失败只影响按需优化，不阻断入房 */
export const trackSpaceStorePresenceState = async (
  redisService: RedisService,
  logger: Logger,
  storeId: number,
  socketId: string,
  now = Date.now(),
): Promise<void> => {
  if (!storeId || !socketId) return;
  const expiresAt = now + SPACE_STORE_PRESENCE_TTL_SECONDS * 1000;
  try {
    await redisService.zadd(
      buildSpaceStorePresenceKey(),
      expiresAt,
      buildSpaceStorePresenceMember(storeId, socketId),
      SPACE_STORE_PRESENCE_TTL_SECONDS,
    );
  } catch (error) {
    logger.debug(
      `空间门店在线态写入失败 storeId=${storeId} reason=${
        error instanceof Error ? error.message : 'UnknownError'
      }`,
    );
  }
};

/** 连接断开时移除该连接的空间门店在线态 */
export const clearSpaceStorePresenceState = async (
  redisService: RedisService,
  logger: Logger,
  storeId: number,
  socketId: string,
): Promise<void> => {
  if (!storeId || !socketId) return;
  try {
    await redisService.zrem(
      buildSpaceStorePresenceKey(),
      buildSpaceStorePresenceMember(storeId, socketId),
    );
  } catch (error) {
    logger.debug(
      `空间门店在线态清理失败 storeId=${storeId} reason=${
        error instanceof Error ? error.message : 'UnknownError'
      }`,
    );
  }
};

/**
 * 读取当前存在在线订阅的门店 ID 列表（固定 2 次 Redis RTT）。
 * 返回 null 表示在线态不可用（Redis 异常），调用方应按「全部门店」兜底。
 */
export const readOnlineSpaceStoreIds = async (
  redisService: RedisService,
  logger: Logger,
  now = Date.now(),
): Promise<number[] | null> => {
  try {
    const key = buildSpaceStorePresenceKey();
    await redisService.zremrangebyscore(key, '-inf', now);
    const members = await redisService.zrange(key, 0, -1);
    const storeIds = new Set<number>();
    for (const member of members) {
      const storeId = Number.parseInt(member.split(':')[0] ?? '', 10);
      if (Number.isInteger(storeId) && storeId > 0) storeIds.add(storeId);
    }
    return Array.from(storeIds);
  } catch (error) {
    logger.debug(
      `空间门店在线态读取失败，按全部门店兜底 reason=${
        error instanceof Error ? error.message : 'UnknownError'
      }`,
    );
    return null;
  }
};
