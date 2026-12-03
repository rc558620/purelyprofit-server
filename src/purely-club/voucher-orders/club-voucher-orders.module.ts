// 纯利宝团购券订单模块：依赖订单促销/微信支付/门店上下文，提供 Club 端团购券订单能力
import { Module } from '@nestjs/common';
import { AuthModule } from '../../purely-profit/auth/auth.module';
import { PrismaModule } from '../../prisma/prisma.module';
import { StoresModule } from '../../purely-profit/stores/stores.module';
import { ClubStoresModule } from '../stores/club-stores.module';
import { ClubWechatPayModule } from '../payments/club-wechat-pay.module';
import { ClubPaymentModeModule } from '../payments/club-payment-mode.module';
import { ClubScanOrderingModule } from '../scan-ordering/club-scan-ordering.module';
import { ClubOrderPromotionsService } from '../orders/club-order-promotions.service';
import { ClubOrderPreviewBreakdownService } from '../orders/club-order-preview-breakdown.service';
import { ClubMemberModule } from '../member/club-member.module';
import { ClubPromotionRepository } from '../shared/club-promotion.repository';
// 新客额度：本店新客在额度耗尽时需阻止下单，依赖该模块提供的预检与扣减
import { NewCustomerQuotaModule } from '../../purely-profit/member/new-customer-quota/new-customer-quota.module';
import { ClubNewCustomerQuotaService } from '../shared/club-new-customer-quota.service';
import { ClubOrderIdempotencyService } from '../shared/club-order-idempotency.service';
import { ClubVoucherOrderContextService } from './club-voucher-order-context.service';
import { ClubVoucherOrderDraftService } from './club-voucher-order-draft.service';
import { ClubVoucherOrderPaymentService } from './club-voucher-order-payment.service';
import { ClubVoucherOrderSettlementService } from './club-voucher-order-settlement.service';
import { ClubVoucherOrderQueryService } from './club-voucher-order-query.service';
import { ClubVoucherOrderRefundService } from './club-voucher-order-refund.service';
import { ClubVoucherRefundConvergenceService } from './club-voucher-refund-convergence.service';
import { ClubVoucherOrderVerifyService } from './club-voucher-order-verify.service';
import { ClubVoucherOrderWechatVerifyService } from './club-voucher-order-wechat-verify.service';
import { ClubVoucherOrdersController } from './club-voucher-orders.controller';
import { ClubVoucherOrdersService } from './club-voucher-orders.service';

@Module({
  imports: [
    AuthModule,
    PrismaModule,
    StoresModule,
    ClubStoresModule,
    ClubMemberModule,
    ClubWechatPayModule,
    // 团购券手动确认支付的闸门由支付模式服务裁决（会真实生成券码并扣库存）
    ClubPaymentModeModule,
    // 团购券支付成功需广播 voucher_order.created（ScanOrderingRealtimeService）
    ClubScanOrderingModule,
    NewCustomerQuotaModule,
  ],
  controllers: [ClubVoucherOrdersController],
  providers: [
    ClubVoucherOrderContextService,
    // 下单前置：算价 / 顾客快照 / 支付意图（含新客额度预检与事务内扣减）
    ClubVoucherOrderDraftService,
    ClubVoucherOrderPaymentService,
    // 支付确认落账（扣库存 / 扣余额 / 扣积分 / 生成券码），由下单服务与回调链路共用
    ClubVoucherOrderSettlementService,
    ClubVoucherOrderQueryService,
    ClubVoucherOrderRefundService,
    // 中断退款收敛（补偿任务 / 微信退款通知共用同一实例）
    ClubVoucherRefundConvergenceService,
    ClubVoucherOrderVerifyService,
    ClubVoucherOrderWechatVerifyService,
    ClubVoucherOrdersService,
    // 订单促销服务与会员等级依赖（与 club-orders 模块共享同一实例来源）
    ClubOrderPromotionsService,
    ClubPromotionRepository,
    // 优惠拆解展示行生成（与服务商品 preview 同口径）
    ClubOrderPreviewBreakdownService,
    ClubNewCustomerQuotaService,
    ClubOrderIdempotencyService,
  ],
  exports: [
    ClubVoucherOrdersService,
    ClubVoucherOrderQueryService,
    // 商家端拒绝接单复用退款链路（含微信原路退回 + 积分返还 + 库存回补）
    ClubVoucherOrderRefundService,
    // 退款回调与定时补偿收敛中断退款（落终态 / 释放占位）
    ClubVoucherRefundConvergenceService,
    // 未支付订单补偿需要回微信查单并补落账（与 C 端「返回商家」查单同一实例）
    ClubVoucherOrderWechatVerifyService,
    // 微信原路退款由 ClubWechatPayModule 提供（团购券 / 扫码点餐共用同一实例）：
    // 这里整体再导出该模块，避免本模块重复声明 provider 造成双实例
    ClubWechatPayModule,
  ],
})
export class ClubVoucherOrdersModule {}
