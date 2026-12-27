import 'reflect-metadata';
import type { INestApplicationContext, Type } from '@nestjs/common';
import {
  excludeWorkerWebsocketGateways,
  releaseWorkerRealtimeAdapterWait,
  WORKER_EXCLUDED_GATEWAYS,
} from './worker-module-prepare';
import { ScanOrderingRealtimeService } from '../purely-club/scan-ordering/scan-ordering-realtime.service';
import { QueueConsumersModule } from './queue-consumers.module';
import { ClubScanOrderingModule } from '../purely-club/scan-ordering/club-scan-ordering.module';
import { ClubServiceCallModule } from '../purely-club/service-call/club-service-call.module';
import { ProfitPaymentsModule } from '../purely-profit/payments/profit-payments.module';
import { ClubPaymentCallbackProcessorModule } from '../purely-club/payments/club-payment-callback-processor.module';
import { SmsModule } from '../purely-profit/marketing/sms/sms.module';
import { SpacesModule } from '../purely-profit/operations/spaces/spaces.module';
import { ScanOrderingModule } from '../purely-profit/operations/scan-ordering/scan-ordering.module';

describe('Worker 非 HTTP 模块元数据准备', () => {
  it('临时剔除 3 个 WS 网关 providers，restore 后完整还原原数组内容', () => {
    const before = WORKER_EXCLUDED_GATEWAYS.map(([moduleClass]) =>
      (Reflect.getMetadata('providers', moduleClass) as unknown[]).slice(),
    );
    for (let i = 0; i < before.length; i++) {
      expect(before[i]).toContain(WORKER_EXCLUDED_GATEWAYS[i][1]);
    }

    const restore = excludeWorkerWebsocketGateways();
    try {
      WORKER_EXCLUDED_GATEWAYS.forEach(([moduleClass, gatewayClass]) => {
        const current = Reflect.getMetadata(
          'providers',
          moduleClass,
        ) as unknown[];
        expect(current).not.toContain(gatewayClass);
      });
    } finally {
      restore();
    }

    WORKER_EXCLUDED_GATEWAYS.forEach(([moduleClass], index) => {
      const restored = Reflect.getMetadata(
        'providers',
        moduleClass,
      ) as unknown[];
      expect(restored).toEqual(before[index]);
    });
  });

  it('业务依赖模块中没有 provider 通过构造函数注入这 3 个 WS 网关（剔除不会破坏 DI）', () => {
    const gatewayClasses = new Set<Type>(
      WORKER_EXCLUDED_GATEWAYS.map(([, gatewayClass]) => gatewayClass),
    );
    const modules = [
      QueueConsumersModule,
      ClubScanOrderingModule,
      ClubServiceCallModule,
      ProfitPaymentsModule,
      ClubPaymentCallbackProcessorModule,
      SmsModule,
      SpacesModule,
      ScanOrderingModule,
    ];

    for (const moduleClass of modules) {
      const providers =
        (Reflect.getMetadata('providers', moduleClass) as unknown[]) ?? [];
      for (const provider of providers) {
        if (typeof provider !== 'function') {
          continue;
        }
        const paramTypes =
          (Reflect.getMetadata('design:paramtypes', provider) as unknown[]) ??
          [];
        for (const paramType of paramTypes) {
          expect(gatewayClasses.has(paramType as Type)).toBe(false);
        }
      }
    }
  });

  it('releaseWorkerRealtimeAdapterWait 调用真实服务的 markSocketIoAdapterReady 放行等待方', () => {
    const markSocketIoAdapterReady = jest.fn();
    const fakeService = {
      markSocketIoAdapterReady,
    } as unknown as ScanOrderingRealtimeService;
    const app = {
      get: jest.fn().mockReturnValue(fakeService),
    } as unknown as INestApplicationContext;

    releaseWorkerRealtimeAdapterWait(app);

    expect(app.get).toHaveBeenCalledWith(ScanOrderingRealtimeService);
    expect(markSocketIoAdapterReady).toHaveBeenCalledTimes(1);
  });
});
