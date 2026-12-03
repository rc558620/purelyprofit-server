import type { Logger } from '@nestjs/common';
import type Redis from 'ioredis';
import { recordRedisOperation } from '../observability';

/** 命令结果判定，用于缓存命中率与慢命令埋点 */
export type RedisOutcome = 'hit' | 'miss' | 'neutral';

/** 慢命令观测配置，来源于 app.slowRedisLogEnabled / app.slowRedisThresholdMs */
export interface RedisObservationOptions {
  slowLogEnabled: boolean;
  slowThresholdMs: number;
}

/**
 * 命令执行上下文：底层 client + 统一埋点入口。
 *
 * 各命令分组（string / hash / set / zset / key）都以此为第一入参，
 * 避免把耗时埋点与慢日志重复写进每一个读写方法。
 */
export interface RedisOpsContext {
  /** 当前可用连接。必须用 getter：客户端被外部关闭（status=end）时可自愈换新，见 createRedisOpsContext */
  readonly client: Redis;
  observe<T>(
    command: string,
    execute: () => Promise<T>,
    resolveOutcome?: (result: T) => RedisOutcome,
  ): Promise<T>;
}

/**
 * Redis 命令观测器：负责耗时埋点与慢命令告警。
 *
 * 从 RedisService 抽出，使服务本体只保留命令编排与连接生命周期职责。
 */
export class RedisCommandObserver {
  constructor(
    private readonly logger: Logger,
    private readonly options: RedisObservationOptions,
  ) {}

  async observe<T>(
    command: string,
    execute: () => Promise<T>,
    resolveOutcome: (result: T) => RedisOutcome = () => 'neutral',
  ): Promise<T> {
    const startedAt = Date.now();
    const result = await execute();
    const durationMs = Date.now() - startedAt;
    const outcome = resolveOutcome(result);

    recordRedisOperation({
      command,
      durationMs,
      outcome,
      slowThresholdMs: this.options.slowThresholdMs,
    });

    if (
      this.options.slowLogEnabled &&
      durationMs >= this.options.slowThresholdMs
    ) {
      this.logger.warn(
        `[slow-redis] ${command} ${durationMs}ms outcome=${outcome}`,
      );
    }

    return result;
  }
}

/**
 * 构造命令执行上下文，供 RedisService 在连接就绪后注入各命令分组。
 *
 * `getClient` 而不是直接传 client：ioredis 一旦进入 `end`（例如进程关闭流程里
 * 已 quit），后续每条命令都会抛 `Connection is closed.` 且永不恢复，
 * 表现为「队列任务一直跑、但所有 Redis 操作静默失败」。用 getter 让每次命令都
 * 拿到当前可用连接，RedisService 在检测到 end 时可以重建连接而无需改调用方。
 */
export const createRedisOpsContext = (
  getClient: () => Redis,
  observer: RedisCommandObserver,
): RedisOpsContext => ({
  get client(): Redis {
    return getClient();
  },
  observe: <T>(
    command: string,
    execute: () => Promise<T>,
    resolveOutcome?: (result: T) => RedisOutcome,
  ): Promise<T> => observer.observe(command, execute, resolveOutcome),
});
