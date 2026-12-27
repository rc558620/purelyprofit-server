import { Injectable, Logger } from '@nestjs/common';
import { DiscoveryService } from '@nestjs/core';
import { WorkerHost } from '@nestjs/bullmq';
import {
  ALL_QUEUE_CONSUMER_PROCESSORS,
  EXPECTED_QUEUE_NAMES,
} from './queue-consumers.constants';

type ProviderWrapper = ReturnType<DiscoveryService['getProviders']>[number];

/**
 * 队列消费者启动自检服务。
 *
 * 用于在启动早期把「模块漏挂导致某个 @Processor 静默未注册、回调入队无人消费」
 * 这类隐性资金事故变成显式的启动失败（由 worker-main 捕获后 exit(1)，交由 systemd 重启与告警）。
 */
@Injectable()
export class QueueConsumersHealthService {
  private readonly logger = new Logger(QueueConsumersHealthService.name);

  constructor(private readonly discoveryService: DiscoveryService) {}

  /**
   * 校验容器中恰好存在全部 15 个 WorkerHost 实例且队列名一一对应，
   * 并等待所有 BullMQ Worker 的 Redis 连接就绪后打印汇总日志。
   *
   * 注意必须在 NestFactory.createApplicationContext 完成之后调用：
   * 只有模块 onModuleInit（BullRegistrar 注册 worker）执行完毕后，
   * WorkerHost.worker 底层实例才已完成初始化。
   */
  async assertConsumersReady(): Promise<number> {
    const instances = this.collectWorkerHostInstances();
    this.assertExpectedProcessors(instances);
    await Promise.all(
      instances.map((instance) => instance.worker.waitUntilReady()),
    );
    this.logger.log(
      `[queue-worker] started pid=${process.pid} processors=${instances.length}`,
    );
    return instances.length;
  }

  private collectWorkerHostInstances(): WorkerHost[] {
    return this.discoveryService
      .getProviders()
      .filter((wrapper) => this.isWorkerHostWrapper(wrapper))
      .map((wrapper) => wrapper.instance as WorkerHost)
      .filter((instance) => instance instanceof WorkerHost);
  }

  private isWorkerHostWrapper(wrapper: ProviderWrapper): boolean {
    const metatype = wrapper.metatype as
      | (new (...args: never[]) => unknown)
      | null;
    if (
      typeof metatype === 'function' &&
      metatype.prototype instanceof WorkerHost
    ) {
      return true;
    }
    return wrapper.instance instanceof WorkerHost;
  }

  private assertExpectedProcessors(instances: WorkerHost[]): void {
    const expectedCount = ALL_QUEUE_CONSUMER_PROCESSORS.length;
    const uniqueClasses = new Set(instances.map((item) => item.constructor));
    if (
      instances.length !== expectedCount ||
      uniqueClasses.size !== expectedCount
    ) {
      throw new Error(
        `[queue-worker] @Processor 实例数量异常：期望 ${expectedCount}，实际 instances=${instances.length} uniqueClasses=${uniqueClasses.size}`,
      );
    }

    ALL_QUEUE_CONSUMER_PROCESSORS.forEach((processorClass, index) => {
      const matched = instances.find(
        (instance) => instance.constructor === processorClass,
      );
      if (!matched) {
        throw new Error(
          `[queue-worker] 缺少 @Processor 注册：${processorClass.name}（队列 ${EXPECTED_QUEUE_NAMES[index]}）`,
        );
      }
      const metadata = Reflect.getMetadata(
        'bullmq:processor_metadata',
        processorClass,
      ) as { name?: string } | undefined;
      if (metadata?.name !== EXPECTED_QUEUE_NAMES[index]) {
        throw new Error(
          `[queue-worker] @Processor 队列名不匹配：${processorClass.name} 期望 ${EXPECTED_QUEUE_NAMES[index]}，实际 ${metadata?.name}`,
        );
      }
    });
  }
}
