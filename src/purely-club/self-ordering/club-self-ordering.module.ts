import { Module } from '@nestjs/common';
import { AuthModule } from '../../purely-profit/auth/auth.module';
import { PrismaModule } from '../../prisma/prisma.module';
import { RedisModule } from '../../redis/redis.module';
import { ClubPaymentLockService } from '../payments/club-payment-lock.service';
import { ClubWechatPayModule } from '../payments/club-wechat-pay.module';
import { ClubPaymentModeModule } from '../payments/club-payment-mode.module';
import { ClubScanOrderingModule } from '../scan-ordering/club-scan-ordering.module';
import { ClubStoresModule } from '../stores/club-stores.module';
import { ClubSelfOrderingController } from './club-self-ordering.controller';
import { ClubSelfOrderingOrderService } from './club-self-ordering-order.service';
import { ClubSelfOrderingIdempotencyService } from './club-self-ordering-order.idempotency.service';
import { ClubSelfOrderingGateService } from './club-self-ordering-order.gate.service';
import { ClubSelfOrderingPricingService } from './club-self-ordering-pricing.service';
import { ClubSelfOrderingWechatVerifyService } from './club-self-ordering-wechat-verify.service';
import { ClubSelfOrderingPaymentService } from './club-self-ordering-payment.service';
import { ClubSelfOrderingPaymentRepository } from './club-self-ordering-payment.repository';
import { ClubSelfOrderingPaymentSettlementService } from './club-self-ordering-payment-settlement.service';
import { ClubSelfOrderingPaymentNotifierService } from './club-self-ordering-payment-notifier.service';
import { ClubSelfOrderingPaymentReconcileService } from './club-self-ordering-payment-reconcile.service';
import { ClubSelfOrderingSessionBridgeService } from './club-self-ordering-session-bridge.service';
import { ClubSelfOrderingService } from './club-self-ordering.service';
import { ClubSelfOrderingMenuService } from './club-self-ordering-menu.service';
import { ProductsModule } from '../../purely-profit/goods/products/products.module';
import { PlatformMembershipAccessModule } from '../../purely-profit/member/platform-membership/platform-membership-access.module';
// 新客额度：本店新客在额度耗尽时需阻止下单，依赖该模块提供的预检与扣减
import { NewCustomerQuotaModule } from '../../purely-profit/member/new-customer-quota/new-customer-quota.module';
import { ClubNewCustomerQuotaService } from '../shared/club-new-customer-quota.service';
import { SpaceSessionLivePreviewModule } from '../../purely-profit/operations/spaces/space-session-live-preview.module';

@Module({
  imports: [
    AuthModule,
    PrismaModule,
    RedisModule,
    ClubStoresModule,
    // 会员过期门店需在 C 端拦截新下单，依赖该模块提供的 MembershipDowngradeService
    PlatformMembershipAccessModule,
    // 自助下单的商品规格校验与权威定价
    ProductsModule,
    // 复用微信 JSAPI 下单能力（该模块只依赖 StoresModule，无循环依赖）
    ClubWechatPayModule,
    // 自助下单开发态确认支付的闸门由支付模式服务裁决
    ClubPaymentModeModule,
    // 复用营销顾客解析（含历史客户认领），避免重复实现这套易错逻辑
    ClubScanOrderingModule,
    NewCustomerQuotaModule,
    // 支付成功后推送空间会话实时金额预览（复用同一发布器）
    SpaceSessionLivePreviewModule,
  ],
  controllers: [ClubSelfOrderingController],
  providers: [
    ClubSelfOrderingService,
    ClubSelfOrderingOrderService,
    // 建单服务的两个协作类：幂等闸门（键校验 / 占位 / 回放）与下单门禁（业态 / 会话 / 会员 / 额度）
    ClubSelfOrderingIdempotencyService,
    ClubSelfOrderingGateService,
    // 商品定价与快照（服务端权威重算），建单服务只负责幂等与事务
    ClubSelfOrderingPricingService,
    ClubSelfOrderingWechatVerifyService,
    ClubSelfOrderingPaymentService,
    ClubSelfOrderingSessionBridgeService,
    ClubSelfOrderingMenuService,
    // 支付编排的三个协作类：订单与支付尝试持久化、事务内落账、事务提交后通知
    ClubSelfOrderingPaymentRepository,
    ClubSelfOrderingPaymentSettlementService,
    ClubSelfOrderingPaymentNotifierService,
    // 支付回调不可达时由服务端主动查单补落账（队列消费者使用）
    ClubSelfOrderingPaymentReconcileService,
    // 支付落账锁仅依赖 RedisService，直接本地提供，避免引入整个 ClubPaymentsModule
    ClubPaymentLockService,
    ClubNewCustomerQuotaService,
  ],
  exports: [
    ClubSelfOrderingService,
    ClubSelfOrderingOrderService,
    ClubSelfOrderingPaymentService,
    ClubSelfOrderingPaymentReconcileService,
  ],
})
export class ClubSelfOrderingModule {}
