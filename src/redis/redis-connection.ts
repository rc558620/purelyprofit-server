import type { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type Redis from 'ioredis';
import {
  createRedisOpsContext,
  RedisCommandObserver,
} from './redis-command-observer';
import type { RedisOpsContext } from './redis-command-observer';
import type { PatternDeleteOptions } from './redis-pattern-delete.util';
import { duplicatePubSubClients } from './redis-pubsub.util';

/**
 * Redis 连接生命周期管理器。
 *
 * 只负责客户端创建、断链自愈、事件监听、探活与 pub/sub 连接复制；
 * 命令编排留在 `RedisService`，避免门面类把连接细节与命令分组混在同一文件。
 */
export class RedisConnection {
  /** 命令耗时埋点与慢命令告警 */
  readonly observer: RedisCommandObserver;

  /** 各命令分组共用的执行上下文（client 走 getter，可在 end 后自愈） */
  readonly ops: RedisOpsContext;

  /** 模式删除所需的日志与慢告警配置 */
  readonly patternDeleteOptions: PatternDeleteOptions;

  private readonly slowLogEnabled: boolean;
  private readonly slowThresholdMs: number;
  private client!: Redis;

  constructor(
    configService: ConfigService,
    private readonly logger: Logger,
    /** 客户端工厂由 RedisService 提供，连接构造统一收敛在基础设施入口 */
    private readonly createClient: () => Redis,
  ) {
    this.slowLogEnabled =
      configService.get<boolean>('app.slowRedisLogEnabled') ?? true;
    this.slowThresholdMs =
      configService.get<number>('app.slowRedisThresholdMs') ?? 20;
    this.observer = new RedisCommandObserver(this.logger, {
      slowLogEnabled: this.slowLogEnabled,
      slowThresholdMs: this.slowThresholdMs,
    });
    this.ops = createRedisOpsContext(() => this.ensureClient(), this.observer);
    this.patternDeleteOptions = {
      logger: this.logger,
      slowLogEnabled: this.slowLogEnabled,
      slowThresholdMs: this.slowThresholdMs,
    };
  }

  /** 建立首个连接并挂载事件监听；若初始化前已有命令触发自愈，则复用该连接 */
  init(): void {
    if (this.client) return;
    this.client = this.createClient();
    this.registerConnectionListeners();
  }

  /**
   * 拿到可用连接；若当前连接已进入 `end`（关闭流程中 quit 过、或连接被外部终止），
   * 重建一个并重新挂事件监听。
   *
   * 不重建的后果是灾难性的静默故障：ioredis 对 `end` 状态的客户端一律抛
   * `Connection is closed.`，retryStrategy 也不再触发，于是**整个进程**的
   * 缓存、节流、实时事件发布全部永久失败，而队列任务照常在跑
   * （BullMQ 用自己的连接）——表现为「补偿任务每轮都在跑，却一笔都没补」。
   */
  ensureClient(): Redis {
    if (this.client && this.client.status !== 'end') return this.client;
    this.logger.warn(
      '[redis] 客户端已关闭（status=end），重建连接；此前该实例上的命令均不可用',
    );
    this.client = this.createClient();
    this.registerConnectionListeners();
    return this.client;
  }

  /** 启动探活：确认连接确实可用 */
  async ping(): Promise<void> {
    await this.ensureClient().ping();
  }

  /** 优雅关闭；已 end 的连接再 quit 会抛错，直接跳过 */
  async quit(): Promise<void> {
    if (this.client?.status === 'end') return;
    await this.client.quit();
  }

  isReady(): boolean {
    return this.client?.status === 'ready';
  }

  isConnectionClosedError(error: unknown): boolean {
    return error instanceof Error && error.message === 'Connection is closed.';
  }

  /** 就绪检查：PING 必须返回 PONG，否则视为依赖异常 */
  async checkReadiness(): Promise<void> {
    const pong = await this.ops.observe('PING', () =>
      this.ensureClient().ping(),
    );
    if (pong !== 'PONG') {
      throw new Error(`unexpected redis ping response: ${String(pong)}`);
    }
  }

  /** 复制出独立的 pub/sub 连接对 */
  createPubSubClients(): { publisher: Redis; subscriber: Redis } {
    return duplicatePubSubClients(this.ensureClient());
  }

  /** 连接事件统一在此注册，便于生命周期方法保持精简 */
  private registerConnectionListeners(): void {
    this.client.on('error', (error: Error) => {
      this.logger.error(
        `[redis] connection error: ${error.message}`,
        error.stack,
      );
    });

    this.client.on('close', () => {
      this.logger.warn(
        '[redis] connection closed, will attempt reconnect via retryStrategy',
      );
    });

    this.client.on('reconnecting', () => {
      this.logger.log('[redis] reconnecting...');
    });

    this.client.on('ready', () => {
      this.logger.log('[redis] connection ready');
    });
  }
}
