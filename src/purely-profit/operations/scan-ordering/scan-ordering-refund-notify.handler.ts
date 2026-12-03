import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { SCAN_ORDERING_REFUND_NO_PREFIX } from '../../../purely-club/scan-ordering/scan-ordering-refund.service';
import { RefundNotifyHandlerRegistry } from '../../../shared/refund-notify/refund-notify-handler.registry';
import type {
  RefundNotifyHandler,
  RefundNotifyInput,
  RefundNotifyOutcome,
} from '../../../shared/refund-notify/refund-notify.types';
import { ScanOrderingOrderRefundWechatService } from './scan-ordering-order-refund-wechat.service';

/**
 * 扫码点餐退款结果回调处理器。
 *
 * 微信退款回调入口（purely-club/payments）只做验签解密，按退款单号前缀 `SR`
 * 把终态通知路由到这里；落库复用与定时查单相同的实现，重复通知幂等。
 *
 * 为什么要绕注册表：回调入口在 purely-club，落库逻辑在 purely-profit，
 * 直接依赖会形成 club → profit 的反向依赖。这里由本模块 onModuleInit 主动登记，
 * 支付回调侧不认识任何业务实现。
 */
@Injectable()
export class ScanOrderingRefundNotifyHandler
  implements RefundNotifyHandler, OnModuleInit
{
  private readonly logger = new Logger(ScanOrderingRefundNotifyHandler.name);

  readonly refundNoPrefix = SCAN_ORDERING_REFUND_NO_PREFIX;
  readonly businessName = 'scan-ordering';

  constructor(
    private readonly registry: RefundNotifyHandlerRegistry,
    private readonly wechatRefundService: ScanOrderingOrderRefundWechatService,
  ) {}

  onModuleInit(): void {
    this.registry.register(this);
    this.logger.log(
      `扫码点餐退款回调处理器已登记，前缀=${this.refundNoPrefix}`,
    );
  }

  handle(input: RefundNotifyInput): Promise<RefundNotifyOutcome> {
    return this.wechatRefundService.applyRefundNotifyByRefundNo({
      refundNo: input.refundNo,
      status: input.status,
      refundId: input.refundId,
    });
  }
}
