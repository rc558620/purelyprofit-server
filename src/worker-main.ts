import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { INestApplicationContext } from '@nestjs/common';
import { WorkerAppModule } from './worker-app.module';
import { QueueConsumersHealthService } from './queue/queue-consumers-health.service';
import {
  excludeWorkerWebsocketGateways,
  releaseWorkerRealtimeAdapterWait,
} from './queue/worker-module-prepare';

const logger = new Logger('QueueWorkerMain');
const SHUTDOWN_TIMEOUT_MS = 55_000;

function formatError(error: unknown): string {
  if (error instanceof Error) {
    return error.stack ?? error.message;
  }
  return String(error);
}

/**
 * 优雅停机：幂等执行一次 app.close()，由 Nest 依次触发 BullMQ Worker 关闭（等待在途 job）、
 * Queue 连接关闭与 PrismaService.onModuleDestroy 断开连接池，完成后退出进程。
 * 不叠加 app.enableShutdownHooks()，避免对 SIGTERM 重复触发 close。
 */
function registerGracefulShutdown(app: INestApplicationContext): void {
  let closingPromise: Promise<void> | null = null;

  const shutdown = (signal: NodeJS.Signals): void => {
    if (closingPromise) {
      return;
    }
    closingPromise = (async (): Promise<void> => {
      const forceExitTimer = setTimeout(() => {
        logger.error(
          `[queue-worker] 优雅停机超过 ${SHUTDOWN_TIMEOUT_MS}ms，强制退出`,
        );
        process.exit(1);
      }, SHUTDOWN_TIMEOUT_MS);
      forceExitTimer.unref();

      logger.log(`[queue-worker] received ${signal}, closing...`);
      try {
        await app.close();
        logger.log('[queue-worker] closed cleanly');
        process.exit(0);
      } catch (error) {
        logger.error(`[queue-worker] 停机异常：${formatError(error)}`);
        process.exit(1);
      }
    })();
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

async function bootstrapWorker(): Promise<void> {
  const restoreMetadata = excludeWorkerWebsocketGateways();
  let app: INestApplicationContext;
  try {
    app = await NestFactory.createApplicationContext(WorkerAppModule, {
      logger: ['error', 'warn', 'log', 'debug'],
    });
  } finally {
    restoreMetadata();
  }
  registerGracefulShutdown(app);
  releaseWorkerRealtimeAdapterWait(app);

  // 确认 15 个 @Processor 均已注册且底层 BullMQ Worker 已连接 Redis（失败抛错走 exit(1)）
  await app.get(QueueConsumersHealthService).assertConsumersReady();
}

async function main(): Promise<void> {
  try {
    await bootstrapWorker();
  } catch (error) {
    logger.error(`[queue-worker] 启动失败：${formatError(error)}`);
    process.exit(1);
  }
}

if (require.main === module) {
  void main();
}
