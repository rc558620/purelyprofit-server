import type { INestApplicationContext, Type } from '@nestjs/common';
import { ClubScanOrderingModule } from '../purely-club/scan-ordering/club-scan-ordering.module';
import { ScanOrderingGateway } from '../purely-club/scan-ordering/scan-ordering.gateway';
import { ScanOrderingRealtimeService } from '../purely-club/scan-ordering/scan-ordering-realtime.service';
import { ClubServiceCallModule } from '../purely-club/service-call/club-service-call.module';
import { ServiceCallGateway } from '../purely-club/service-call/service-call.gateway';
import { ProfitPaymentsModule } from '../purely-profit/payments/profit-payments.module';
import { PlatformPaymentGateway } from '../purely-profit/payments/platform-payment.gateway';

/**
 * Worker 进程闭包中会被业务模块间接带入的 Socket.IO 网关。
 * 经 Grep 核实这些 Gateway 只负责 HTTP 进程内 WS 宿主绑定，没有任何业务 provider 注入它们。
 */
export const WORKER_EXCLUDED_GATEWAYS: ReadonlyArray<readonly [Type, Type]> = [
  [ClubScanOrderingModule, ScanOrderingGateway],
  [ClubServiceCallModule, ServiceCallGateway],
  [ProfitPaymentsModule, PlatformPaymentGateway],
];

/**
 * 在 Nest 扫描模块元数据前，从声明模块的 providers 元数据里临时剔除上述 WS 网关。
 *
 * 原因：createApplicationContext 不会挂载 Socket.IO adapter（也不应监听端口/创建 WS 网关），
 * 若让网关实例进入容器，ScanOrderingGateway.onApplicationBootstrap 会因 this.server 为空直接抛错。
 * 只在独立队列进程入口调用（HTTP 进程是独立 OS 进程、内存完全隔离）；
 * 返回恢复函数，在 createApplicationContext 完成后立即还原原始元数据，不留全局副作用。
 */
export function excludeWorkerWebsocketGateways(): () => void {
  const originals: Array<{ moduleClass: Type; providers: unknown[] }> = [];
  for (const [moduleClass, gatewayClass] of WORKER_EXCLUDED_GATEWAYS) {
    const providers =
      (Reflect.getMetadata('providers', moduleClass) as
        | unknown[]
        | undefined) ?? [];
    originals.push({ moduleClass, providers: [...providers] });
    Reflect.defineMetadata(
      'providers',
      providers.filter((provider) => provider !== gatewayClass),
      moduleClass,
    );
  }

  return (): void => {
    for (const item of originals) {
      Reflect.defineMetadata('providers', item.providers, item.moduleClass);
    }
  };
}

/**
 * 非 HTTP 进程没有本地 Socket.IO namespace，也没有人调用 markSocketIoAdapterReady。
 * 主动放行该信号后，ScanOrderingRealtimeService 若收到无 storeId 广播消息而进入本地分发，
 * 不会永久挂在 waitForAdapterReady()（namespace 为空时 `namespace?.emit` 本身就是空操作）。
 * 跨进程实时通知链路不受影响：Worker 发布事件本就通过 redisService.publish 走 Redis Pub/Sub。
 */
export function releaseWorkerRealtimeAdapterWait(
  app: INestApplicationContext,
): void {
  app.get(ScanOrderingRealtimeService).markSocketIoAdapterReady();
}
