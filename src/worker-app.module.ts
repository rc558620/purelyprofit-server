import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import configuration from './config/configuration';
import { PrismaModule } from './prisma/prisma.module';
import { RedisModule } from './redis/redis.module';
import { AuditLogModule } from './shared/audit-log.module';
import { AlertModule } from './shared/alert/alert.module';
import { RefundNotifyModule } from './shared/refund-notify/refund-notify.module';
import { AccessControlModule } from './purely-profit/access-control/access-control.module';
import { QueueConsumersModule } from './queue/queue-consumers.module';

/**
 * 队列消费进程根模块（不监听 HTTP 端口、不挂载 WS 网关适配器、不开 Swagger）。
 *
 * 仅装配消费者 DI 所需的全局基础设施与 QueueConsumersModule：
 * - ConfigModule.forRoot：与 AppModule 完全一致（全局配置 + .env 兜底）
 * - PrismaModule / RedisModule / AuditLogModule：全局数据与审计能力
 * - AlertModule（@Global）：资金链路告警（支付回调重试耗尽、落账失败等人工触达）
 * - RefundNotifyModule（@Global）：退款结果回调路由表（各业务初始化时往里登记处理器）
 * - AccessControlModule（@Global）：业务服务注入 AccessControlService 等全局权限能力
 *
 * 刻意不 import AppModule，避免把 HTTP 业务 Controller、全局限流守卫和 HTTP 装配拉进队列进程。
 */
@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      load: [configuration],
      envFilePath: '.env',
    }),
    PrismaModule,
    RedisModule,
    AuditLogModule,
    AlertModule,
    RefundNotifyModule,
    AccessControlModule,
    QueueConsumersModule,
  ],
})
export class WorkerAppModule {}
