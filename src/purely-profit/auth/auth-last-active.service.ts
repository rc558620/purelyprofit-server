import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import {
  AUTH_LAST_ACTIVE_BATCH_SIZE,
  AUTH_LAST_ACTIVE_FLUSH_INTERVAL_MS,
  AUTH_LAST_ACTIVE_THROTTLE_MS,
} from './auth.constants';

/**
 * lastActiveAt 批量落库服务。
 *
 * 鉴权热路径只做内存入队，不占用数据库连接；定时批量 updateMany 写入，
 * 同一用户 5 分钟节流窗口内只入队一次（与 user 缓存 TTL 对齐）。
 * 避免缓存里 lastActiveAt 过期态触发每请求 UPDATE ... RETURNING，
 * 在高并发下造成行锁等待与连接池耗尽。
 */
@Injectable()
export class AuthLastActiveService implements OnModuleDestroy {
  private static readonly logger = new Logger(AuthLastActiveService.name);
  private readonly pending = new Map<number, Date>();
  private readonly queuedAt = new Map<number, number>();
  private readonly flushTimer: NodeJS.Timeout;

  constructor(private readonly prisma: PrismaService) {
    this.flushTimer = setInterval(() => {
      void this.flush();
    }, AUTH_LAST_ACTIVE_FLUSH_INTERVAL_MS);
    this.flushTimer.unref?.();
  }

  /** 记录用户活跃时间；节流窗口内重复调用直接忽略，不产生任何 IO。 */
  touch(userId: number, activeAt: Date = new Date()): void {
    const activeAtMs = activeAt.getTime();
    const lastQueuedAt = this.queuedAt.get(userId);
    if (
      lastQueuedAt !== undefined &&
      activeAtMs - lastQueuedAt < AUTH_LAST_ACTIVE_THROTTLE_MS
    ) {
      return;
    }
    this.queuedAt.set(userId, activeAtMs);
    const pendingAt = this.pending.get(userId);
    if (!pendingAt || pendingAt.getTime() < activeAtMs) {
      this.pending.set(userId, activeAt);
    }
  }

  /** 批量刷新待写入的 lastActiveAt；失败时回填待写队列，下一轮重试。 */
  async flush(): Promise<void> {
    if (this.pending.size === 0) {
      return;
    }
    const entries = Array.from(this.pending.entries());
    this.pending.clear();
    const activeAt = new Date();
    try {
      for (let i = 0; i < entries.length; i += AUTH_LAST_ACTIVE_BATCH_SIZE) {
        const ids = entries
          .slice(i, i + AUTH_LAST_ACTIVE_BATCH_SIZE)
          .map(([userId]) => userId);
        await this.prisma.user.updateMany({
          where: { id: { in: ids } },
          data: { lastActiveAt: activeAt },
        });
      }
      this.pruneQueuedAt(activeAt.getTime());
    } catch (error: unknown) {
      this.requeue(entries);
      AuthLastActiveService.logger.warn(
        `批量更新 lastActiveAt 失败，等待下一轮重试: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async onModuleDestroy(): Promise<void> {
    clearInterval(this.flushTimer);
    await this.flush();
  }

  private requeue(entries: Array<[number, Date]>): void {
    for (const [userId, activeAt] of entries) {
      const current = this.pending.get(userId);
      if (!current || current.getTime() < activeAt.getTime()) {
        this.pending.set(userId, activeAt);
      }
    }
  }

  private pruneQueuedAt(nowMs: number): void {
    for (const [userId, queuedAtMs] of this.queuedAt) {
      if (nowMs - queuedAtMs >= AUTH_LAST_ACTIVE_THROTTLE_MS) {
        this.queuedAt.delete(userId);
      }
    }
  }
}
