import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { ThrottlerModule, ThrottlerGuard } from '@nestjs/throttler';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { ThrottlerStorageRedisService } from '@nest-lab/throttler-storage-redis';
import { createRedisClient } from './redis/redis.service';
import { buildRedisConnectionOptions } from './shared/redis-connection.utils';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { AccessControlModule } from './purely-profit/access-control/access-control.module';
import { AuthModule } from './purely-profit/auth/auth.module';
import configuration from './config/configuration';
import { PrismaModule } from './prisma/prisma.module';
import { RedisModule } from './redis/redis.module';
import { EmployeesModule } from './purely-profit/staff/employees/employees.module';
import { MembersModule } from './purely-profit/member/members/members.module';
import { StoresModule } from './purely-profit/stores/stores.module';
import { StaffModule } from './purely-profit/staff/seats/staff.module';
import { SubscriptionsModule } from './purely-profit/subscriptions/subscriptions.module';
import { PlatformMembershipModule } from './purely-profit/member/platform-membership/platform-membership.module';
import { InviteRushActivityModule } from './purely-profit/member/invite-rush-activity/invite-rush-activity.module';
import { WithdrawalsModule } from './purely-profit/member/withdrawals/withdrawals.module';
import { BusinessAnalysisModule } from './purely-profit/dashboard/business-analysis/business-analysis.module';
import { CategoriesModule } from './purely-profit/goods/categories/categories.module';
import { CostsModule } from './purely-profit/operations/costs/costs.module';
import { CustodyModule } from './purely-profit/operations/custody/custody.module';
import { FinanceModule } from './purely-profit/finance/finance.module';
import { InventoryModule } from './purely-profit/goods/inventory/inventory.module';
import { MarketingModule } from './purely-profit/marketing/marketing.module';
import { MemberCardsModule } from './purely-profit/member/cards/member-cards.module';
import { SmsModule } from './purely-profit/marketing/sms/sms.module';
import { ProductsModule } from './purely-profit/goods/products/products.module';
import { PurchasesModule } from './purely-profit/operations/purchases/purchases.module';
import { SuppliersModule } from './purely-profit/operations/suppliers/suppliers.module';
import { ProfitDetailModule } from './purely-profit/dashboard/profit-detail/profit-detail.module';
import { SalesRecordModule } from './purely-profit/operations/sales-record/sales-record.module';
import { SpacesModule } from './purely-profit/operations/spaces/spaces.module';
import { ScanOrderingModule } from './purely-profit/operations/scan-ordering/scan-ordering.module';
import { ServiceCallManagementModule } from './purely-profit/operations/service-call/service-call-management.module';
import { DashboardHomeModule } from './purely-profit/dashboard/dashboard-home/dashboard-home.module';
import { HandoverModule } from './purely-profit/operations/handover/handover.module';
import { VoucherOrdersModule } from './purely-profit/operations/voucher-orders/voucher-orders.module';
import { SelfOrderingManageModule } from './purely-profit/operations/self-ordering/self-ordering-manage.module';
import { NotificationsModule } from './purely-profit/notifications/notifications.module';
import { CommissionModule } from './purely-profit/operations/commission/commission.module';
import { PulseSessionModule } from './purely-pulse/session/session.module';
import { PulseOnboardingModule } from './purely-pulse/onboarding/onboarding.module';
import { PulseMembershipModule } from './purely-pulse/membership/membership.module';
import { PulseSmsModule } from './purely-pulse/marketing/sms/pulse-sms.module';
import { PulseMembershipSettingsModule } from './purely-pulse/membership-settings/membership-settings.module';
import { PulseDashboardModule } from './purely-pulse/dashboard/dashboard.module';
import { BusinessEventsModule } from './purely-profit/business-events/business-events.module';
import { ClientErrorsModule } from './purely-profit/client-errors/client-errors.module';
import { PulseGrowthModule } from './purely-pulse/growth/growth.module';
import { PulseAuthModule } from './purely-pulse/auth/pulse-auth.module';
import { ClubAuthModule } from './purely-club/auth/club-auth.module';
import { ClubCareRecordsModule } from './purely-club/care-records/club-care-records.module';
import { ClubCustodyModule } from './purely-club/custody/club-custody.module';
import { ClubHomeModule } from './purely-club/home/club-home.module';
import { ClubMemberModule } from './purely-club/member/club-member.module';
import { ClubOrdersModule } from './purely-club/orders/club-orders.module';
import { ClubPaymentsModule } from './purely-club/payments/club-payments.module';
import { ClubPaymentModeModule } from './purely-club/payments/club-payment-mode.module';
import { ProfitPaymentsModule } from './purely-profit/payments/profit-payments.module';
import { PlatformPaymentCallbackModule } from './purely-profit/payments/platform-payment-callback.module';
import { ClubProductsModule } from './purely-club/products/club-products.module';
import { ClubProductBootstrapModule } from './purely-club/products/bootstrap/club-product-bootstrap.module';
import { ClubPromotionsModule } from './purely-club/promotions/club-promotions.module';
import { ClubCheckInModule } from './purely-club/check-in/club-check-in.module';
import { ClubRechargeModule } from './purely-club/recharge/club-recharge.module';
import { ClubRecordsModule } from './purely-club/records/club-records.module';
import { ClubPointsModule } from './purely-club/points/club-points.module';
import { ClubVoucherOrdersModule } from './purely-club/voucher-orders/club-voucher-orders.module';
import { ClubStoresModule } from './purely-club/stores/club-stores.module';
import { ClubScanOrderingModule } from './purely-club/scan-ordering/club-scan-ordering.module';
import { ClubServiceCallModule } from './purely-club/service-call/club-service-call.module';
import { ClubSelfOrderingModule } from './purely-club/self-ordering/club-self-ordering.module';
import { PulseDevModeModule } from './purely-pulse/dev-mode/pulse-dev-mode.module';
import { PulseClubPaymentAdminModule } from './purely-pulse/payments/pulse-club-payment-admin.module';
import { QueueModule } from './queue/queue.module';
import { CacheControlInterceptor } from './shared/cache-control.interceptor';
import { ResponseSanitizerInterceptor } from './shared/response-sanitizer.interceptor';
import { AuditLogModule } from './shared/audit-log.module';
import { AlertModule } from './shared/alert/alert.module';
import { RefundNotifyModule } from './shared/refund-notify/refund-notify.module';
import { UploadModule } from './shared/upload.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      load: [configuration],
      envFilePath: '.env',
    }),
    ThrottlerModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => {
        const redisOptions = buildRedisConnectionOptions(configService);
        const redisClient = createRedisClient(redisOptions);

        return {
          throttlers: [
            {
              name: 'default',
              // @nestjs/throttler v5+ 的 ttl 单位是**毫秒**，而配置项语义是秒，
              // 必须换算；否则 60 只等于 60ms 窗口，全局限流事实上不生效
              ttl:
                (configService.get<number>('app.throttleTtlSeconds') ?? 60) *
                1000,
              limit: configService.get<number>('app.throttleLimit') ?? 100,
            },
          ],
          /**
           * 使用 Redis 存储：集群模式下所有 worker 共享同一限流计数器，
           * 确保同一 IP 在整个集群中的请求频率受到正确限制。
           * 默认内存存储下各 worker 独立计数，实际限流倍数 = worker 数 × limit。
           */
          storage: new ThrottlerStorageRedisService(redisClient),
        };
      },
    }),
    PrismaModule,
    AuditLogModule,
    // 资金链路告警（@Global）：支付回调重试耗尽、落账失败等事故的人工触达通道
    AlertModule,
    // 退款结果回调路由器（@Global）：各业务按退款单号前缀登记自己的落库逻辑
    RefundNotifyModule,
    UploadModule,
    RedisModule,
    QueueModule,
    AccessControlModule,
    AuthModule,
    EmployeesModule,
    MembersModule,
    StoresModule,
    StaffModule,
    SubscriptionsModule,
    PlatformMembershipModule,
    InviteRushActivityModule,
    WithdrawalsModule,
    BusinessAnalysisModule,
    CostsModule,
    CustodyModule,
    FinanceModule,
    MarketingModule,
    // 商家端会员卡：卡模板 / 持卡实例 / 核销流水 / 开台识别
    MemberCardsModule,
    CategoriesModule,
    ProductsModule,
    SuppliersModule,
    PurchasesModule,
    SmsModule,
    InventoryModule,
    ProfitDetailModule,
    SalesRecordModule,
    SpacesModule,
    CommissionModule,
    ScanOrderingModule,
    ServiceCallManagementModule,
    DashboardHomeModule,
    HandoverModule,
    VoucherOrdersModule,
    SelfOrderingManageModule,
    NotificationsModule,
    BusinessEventsModule,
    ClientErrorsModule,
    PulseSessionModule,
    PulseOnboardingModule,
    PulseMembershipModule,
    PulseSmsModule,
    PulseMembershipSettingsModule,
    PulseDashboardModule,
    PulseGrowthModule,
    PulseAuthModule,
    ClubAuthModule,
    ClubCustodyModule,
    ClubHomeModule,
    ClubMemberModule,
    ClubOrdersModule,
    ClubPaymentsModule,
    ClubPaymentModeModule,
    ProfitPaymentsModule,
    PlatformPaymentCallbackModule,
    ClubProductsModule,
    ClubProductBootstrapModule,
    ClubPromotionsModule,
    ClubCheckInModule,
    ClubRechargeModule,
    ClubRecordsModule,
    ClubCareRecordsModule,
    ClubPointsModule,
    ClubVoucherOrdersModule,
    ClubStoresModule,
    ClubScanOrderingModule,
    ClubServiceCallModule,
    ClubSelfOrderingModule,
    PulseDevModeModule,
    // 平台运营：支付回调落账死信处理与人工补单入口
    PulseClubPaymentAdminModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    /**
     * 全局限流守卫：默认同一 IP 60 秒内最多 100 次请求。
     * auth 相关接口在各自 controller 中通过 @Throttle 覆盖为更严格的配置。
     */
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    /**
     * 全局 Cache-Control 响应头拦截器。
     * 仅对标注了 @CacheControl() 装饰器的接口添加 Cache-Control 头，
     * 用于指导客户端缓存纯读接口的响应，减少不必要的回源请求。
     */
    { provide: APP_INTERCEPTOR, useClass: CacheControlInterceptor },
    { provide: APP_INTERCEPTOR, useClass: ResponseSanitizerInterceptor },
  ],
})
export class AppModule {}
