import { Global, Module } from '@nestjs/common';
import { RefundNotifyHandlerRegistry } from './refund-notify-handler.registry';

/**
 * 退款回调处理器注册表模块。
 *
 * 设为 @Global 的理由与 AlertModule 一致：业务侧（purely-profit）与支付回调侧
 * （purely-club/payments）分属不同模块，逐级 import 会形成反向依赖；
 * 用全局注册表把「路由」与「实现」解耦，新增业务只需在自己的模块里登记，
 * 支付回调入口保持不变。
 */
@Global()
@Module({
  providers: [RefundNotifyHandlerRegistry],
  exports: [RefundNotifyHandlerRegistry],
})
export class RefundNotifyModule {}
