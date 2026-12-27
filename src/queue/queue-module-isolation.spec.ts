import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import type { Type } from '@nestjs/common';
import { BullModule, WorkerHost } from '@nestjs/bullmq';
import type { DiscoveryService } from '@nestjs/core';
import { AppModule } from '../app.module';
import { WorkerAppModule } from '../worker-app.module';
import { QueueModule } from './queue.module';
import { QueueConsumersModule } from './queue-consumers.module';
import { QueueSchedulerService } from './queue-scheduler.service';
import { QueueConsumersHealthService } from './queue-consumers-health.service';
import {
  ALL_QUEUE_CONSUMER_PROCESSORS,
  EXPECTED_QUEUE_NAMES,
  PRODUCER_REGISTER_QUEUE_NAMES,
  QUEUE_CONSUMER_PROCESSORS,
} from './queue-consumers.constants';
import { CLUB_PAYMENT_CALLBACK_QUEUE_NAME } from '../purely-club/payments/club-payment-callback-queue.constants';
import { ClubPaymentCallbackProcessor } from './club-payment-callback.processor';
import { ClubPaymentCallbackQueueModule } from '../purely-club/payments/club-payment-callback-queue.module';
import { ClubPaymentCallbackProcessorModule } from '../purely-club/payments/club-payment-callback-processor.module';
import { RetentionCleanupService } from './retention-cleanup.service';
import { SaleOrderItemsArchiveService } from './sale-order-items-archive.service';
import { ClubVoucherOrderExpiryService } from './club-voucher-order-expiry.service';
import { PrismaModule } from '../prisma/prisma.module';
import { RedisModule } from '../redis/redis.module';
import { AuditLogModule } from '../shared/audit-log.module';
import { AlertModule } from '../shared/alert/alert.module';
import { RefundNotifyModule } from '../shared/refund-notify/refund-notify.module';
import { AccessControlModule } from '../purely-profit/access-control/access-control.module';
import { SpacesModule } from '../purely-profit/operations/spaces/spaces.module';
import { ScanOrderingModule } from '../purely-profit/operations/scan-ordering/scan-ordering.module';
import { SmsModule } from '../purely-profit/marketing/sms/sms.module';
import { ClubScanOrderingModule } from '../purely-club/scan-ordering/club-scan-ordering.module';
import { ClubSelfOrderingModule } from '../purely-club/self-ordering/club-self-ordering.module';

const PROCESSOR_METADATA_KEY = 'bullmq:processor_metadata';
const QUEUE_TOKEN_PREFIX = 'BullQueue_';

interface ModuleClosureInfo {
  moduleClasses: Set<Type>;
  providers: unknown[];
  moduleList: Type[];
}

interface DynamicModuleLike {
  module?: unknown;
  imports?: unknown[];
  providers?: unknown[];
  exports?: unknown[];
}

function isClassRef(value: unknown): value is Type {
  return typeof value === 'function';
}

function resolveModuleRef(ref: unknown): unknown {
  if (
    ref &&
    typeof ref === 'object' &&
    typeof (ref as { forwardRef?: unknown }).forwardRef === 'function'
  ) {
    return (ref as { forwardRef: () => unknown }).forwardRef();
  }
  return ref;
}

function getMetaArray(target: object, key: string): unknown[] {
  return (Reflect.getMetadata(key, target) as unknown[] | undefined) ?? [];
}

/**
 * 纯元数据闭包遍历（迭代栈实现）：只读 @Module / 动态模块的 imports 与 providers 元数据，
 * 绝不实例化任何 provider（不会触发真实 Prisma / Redis 连接）。
 */
function collectModuleClosure(rootModule: Type): ModuleClosureInfo {
  const visitedClasses = new Set<Type>();
  const visitedDynamic = new Set<object>();
  const moduleClasses = new Set<Type>();
  const moduleList: Type[] = [];
  const providers: unknown[] = [];
  const stack: unknown[] = [rootModule];

  while (stack.length > 0) {
    const item = resolveModuleRef(stack.pop());
    if (isClassRef(item)) {
      if (visitedClasses.has(item)) {
        continue;
      }
      visitedClasses.add(item);
      moduleClasses.add(item);
      moduleList.push(item);
      providers.push(...getMetaArray(item, 'providers'));
      stack.push(...getMetaArray(item, 'imports'));
    } else if (item && typeof item === 'object') {
      const dynamicModule = item as DynamicModuleLike;
      if (visitedDynamic.has(dynamicModule)) {
        continue;
      }
      visitedDynamic.add(dynamicModule);
      providers.push(...(dynamicModule.providers ?? []));
      if (dynamicModule.module) {
        stack.push(dynamicModule.module);
      }
      stack.push(...(dynamicModule.imports ?? []));
    }
  }

  return { moduleClasses, providers, moduleList };
}

function isProcessorClass(value: unknown): value is Type {
  if (typeof value !== 'function') {
    return false;
  }
  return (
    Boolean(value.prototype && value.prototype instanceof WorkerHost) ||
    Boolean(Reflect.getMetadata(PROCESSOR_METADATA_KEY, value))
  );
}

function isBullDynamicModule(item: unknown): item is DynamicModuleLike {
  return Boolean(
    item &&
    typeof item === 'object' &&
    (item as DynamicModuleLike).module === BullModule,
  );
}

function getQueueNameFromExport(provider: unknown): string | undefined {
  if (!provider || typeof provider !== 'object') {
    return undefined;
  }
  const token = (provider as { provide?: unknown }).provide;
  if (typeof token === 'string' && token.startsWith(QUEUE_TOKEN_PREFIX)) {
    return token.slice(QUEUE_TOKEN_PREFIX.length);
  }
  return undefined;
}

function isNonEmptyString(value: string | undefined): value is string {
  return typeof value === 'string' && value.length > 0;
}

function extractQueueNamesFromRegisterModules(imports: unknown[]): string[] {
  return imports
    .map(resolveModuleRef)
    .filter(isBullDynamicModule)
    .flatMap((dynamicModule) =>
      (dynamicModule.exports ?? []).map(getQueueNameFromExport),
    )
    .filter(isNonEmptyString);
}

function assertQueueConsumersModuleShape(): void {
  const consumerProviders = getMetaArray(QueueConsumersModule, 'providers');
  expect(consumerProviders).not.toContain(ClubPaymentCallbackProcessor);
  expect(consumerProviders).toHaveLength(QUEUE_CONSUMER_PROCESSORS.length + 5);

  const consumerExports = getMetaArray(QueueConsumersModule, 'exports');
  expect(consumerExports.filter(isProcessorClass)).toEqual([]);
}

function assertWorkerQueueTokensAndInfra(closure: ModuleClosureInfo): void {
  const workerRegisterImports = closure.moduleList.flatMap((moduleClass) =>
    getMetaArray(moduleClass, 'imports'),
  );
  const registeredQueueNames = new Set(
    extractQueueNamesFromRegisterModules(workerRegisterImports),
  );
  for (const queueName of EXPECTED_QUEUE_NAMES) {
    expect(registeredQueueNames.has(queueName)).toBe(true);
  }

  // 全局钩子与基础设施齐备；绝不 import 整个 AppModule
  const requiredModules = [
    PrismaModule,
    RedisModule,
    AuditLogModule,
    AlertModule,
    RefundNotifyModule,
    AccessControlModule,
    QueueModule,
    QueueConsumersModule,
    ClubPaymentCallbackProcessorModule,
  ];
  for (const requiredModule of requiredModules) {
    expect(closure.moduleClasses.has(requiredModule)).toBe(true);
  }
  expect(closure.moduleClasses.has(AppModule)).toBe(false);
}

describe('队列模块进程隔离元数据闭包（HTTP 零消费者 / Worker 恰好 15 个消费者）', () => {
  it('全部 15 个期望处理器均为 WorkerHost 子类，且类与队列名一一对应', () => {
    expect(ALL_QUEUE_CONSUMER_PROCESSORS).toHaveLength(15);
    expect(EXPECTED_QUEUE_NAMES).toHaveLength(15);
    expect(new Set(EXPECTED_QUEUE_NAMES).size).toBe(15);

    ALL_QUEUE_CONSUMER_PROCESSORS.forEach((processorClass, index) => {
      expect(isProcessorClass(processorClass)).toBe(true);
      expect(processorClass.prototype).toBeInstanceOf(WorkerHost);
      const metadata = Reflect.getMetadata(
        PROCESSOR_METADATA_KEY,
        processorClass,
      ) as { name?: string };
      expect(metadata.name).toBe(EXPECTED_QUEUE_NAMES[index]);
    });
  });

  it('QueueModule 只保留队列注册与基础设施：14 个 registerQueue + 支付回调队列注册，providers 为空', () => {
    const queueModuleImports =
      (Reflect.getMetadata('imports', QueueModule) as unknown[]) ?? [];
    const queueModuleProviders =
      (Reflect.getMetadata('providers', QueueModule) as unknown[]) ?? [];

    const directRegisterNames =
      extractQueueNamesFromRegisterModules(queueModuleImports);
    expect(directRegisterNames.slice().sort()).toEqual(
      [...PRODUCER_REGISTER_QUEUE_NAMES].sort(),
    );
    expect(directRegisterNames).toHaveLength(14);

    expect(queueModuleImports).toContain(ClubPaymentCallbackQueueModule);
    const callbackQueueImports =
      (Reflect.getMetadata(
        'imports',
        ClubPaymentCallbackQueueModule,
      ) as unknown[]) ?? [];
    expect(extractQueueNamesFromRegisterModules(callbackQueueImports)).toEqual([
      CLUB_PAYMENT_CALLBACK_QUEUE_NAME,
    ]);

    // 总队列名集合 = 15 个且一字不差
    expect(
      new Set([...directRegisterNames, CLUB_PAYMENT_CALLBACK_QUEUE_NAME]),
    ).toEqual(new Set(EXPECTED_QUEUE_NAMES));

    expect(queueModuleProviders).toEqual([]);
    expect(Reflect.getMetadata('exports', QueueModule)).toEqual([BullModule]);
    expect(queueModuleImports).not.toContain(
      ClubPaymentCallbackProcessorModule,
    );
    expect(queueModuleImports).not.toContain(QueueConsumersModule);
  });

  it('AppModule（HTTP 进程）完整 import 闭包不含任何 @Processor / WorkerHost，也不含 QueueSchedulerService 与消费者模块', () => {
    const closure = collectModuleClosure(AppModule);
    const processorsInHttp = closure.providers.filter(isProcessorClass);
    const processorClassNames = processorsInHttp.map(
      (cls) => (cls as { name?: string }).name,
    );

    expect(processorClassNames).toEqual([]);
    expect(closure.providers).not.toContain(QueueSchedulerService);
    expect(closure.providers).not.toContain(RetentionCleanupService);
    expect(closure.providers).not.toContain(SaleOrderItemsArchiveService);
    expect(closure.providers).not.toContain(ClubVoucherOrderExpiryService);

    expect(closure.moduleClasses.has(QueueModule)).toBe(true);
    expect(closure.moduleClasses.has(QueueConsumersModule)).toBe(false);
    expect(closure.moduleClasses.has(ClubPaymentCallbackProcessorModule)).toBe(
      false,
    );
    expect(closure.moduleClasses.has(WorkerAppModule)).toBe(false);

    // HTTP 原有顶层业务模块仍保留，不依赖 QueueModule 传递装配
    expect(closure.moduleClasses.has(SpacesModule)).toBe(true);
    expect(closure.moduleClasses.has(ScanOrderingModule)).toBe(true);
    expect(closure.moduleClasses.has(SmsModule)).toBe(true);
    expect(closure.moduleClasses.has(ClubScanOrderingModule)).toBe(true);
    expect(closure.moduleClasses.has(ClubSelfOrderingModule)).toBe(true);
  });

  it('WorkerAppModule（队列进程）闭包恰好注册全部 15 个 @Processor（ClubPaymentCallbackProcessor 仅 1 次）与调度器/全局基础设施', () => {
    const closure = collectModuleClosure(WorkerAppModule);
    const processorClasses = closure.providers.filter(isProcessorClass);
    const processorNames = processorClasses.map(
      (cls) => (cls as { name?: string }).name,
    );

    expect(processorClasses).toHaveLength(15);
    expect(new Set(processorClasses).size).toBe(15);
    expect(
      processorNames.filter((name) => name === 'ClubPaymentCallbackProcessor'),
    ).toHaveLength(1);
    expect(new Set(processorClasses)).toEqual(
      new Set(ALL_QUEUE_CONSUMER_PROCESSORS),
    );

    assertQueueConsumersModuleShape();

    // 调度器与仅供 Processor 使用的 3 个 Service 只在 Worker 容器
    for (const workerOnlyProvider of [
      QueueSchedulerService,
      RetentionCleanupService,
      SaleOrderItemsArchiveService,
      ClubVoucherOrderExpiryService,
      QueueConsumersHealthService,
    ]) {
      expect(closure.providers).toContain(workerOnlyProvider);
    }

    assertWorkerQueueTokensAndInfra(closure);
  });
});

describe('QueueConsumersHealthService 启动自检防漏挂保护', () => {
  const createWrappers = (classes: readonly Type[]) => {
    const waitUntilMocks: jest.Mock[] = [];
    const wrappers = classes.map((cls) => {
      const waitUntilReady = jest.fn().mockResolvedValue(undefined);
      waitUntilMocks.push(waitUntilReady);
      const instance = Object.create(cls.prototype) as Record<string, unknown>;
      instance._worker = { waitUntilReady };
      return { metatype: cls, instance };
    });
    const discoveryService = {
      getProviders: jest.fn().mockReturnValue(wrappers),
    } as unknown as DiscoveryService;
    return { discoveryService, waitUntilMocks };
  };

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('15 个处理器齐备且队列名匹配时，等待全部 worker ready 并打印 processors=15 汇总日志', async () => {
    const { discoveryService, waitUntilMocks } = createWrappers(
      ALL_QUEUE_CONSUMER_PROCESSORS,
    );
    const logSpy = jest
      .spyOn(Logger.prototype, 'log')
      .mockImplementation(() => undefined);

    const service = new QueueConsumersHealthService(discoveryService);
    await expect(service.assertConsumersReady()).resolves.toBe(15);

    for (const waitUntilMock of waitUntilMocks) {
      expect(waitUntilMock).toHaveBeenCalledTimes(1);
    }
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('[queue-worker] started pid='),
    );
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('processors=15'),
    );
  });

  it('漏挂任意 1 个 Processor（仅 14 个实例）时直接抛错，拒绝带病启动', async () => {
    const { discoveryService } = createWrappers(
      ALL_QUEUE_CONSUMER_PROCESSORS.slice(0, 14),
    );
    const service = new QueueConsumersHealthService(discoveryService);
    await expect(service.assertConsumersReady()).rejects.toThrow(
      '@Processor 实例数量异常',
    );
  });

  it('支付回调处理器被重复实例化导致实例数/类数不一致时抛错', async () => {
    const duplicatedClasses = [
      ...ALL_QUEUE_CONSUMER_PROCESSORS,
      ClubPaymentCallbackProcessor,
    ];
    const { discoveryService } = createWrappers(duplicatedClasses);
    const service = new QueueConsumersHealthService(discoveryService);
    await expect(service.assertConsumersReady()).rejects.toThrow(
      '@Processor 实例数量异常',
    );
  });
});
