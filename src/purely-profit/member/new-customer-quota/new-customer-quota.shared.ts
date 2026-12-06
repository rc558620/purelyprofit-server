// 新用户额度跨层共用件：业务异常构造（service 与 .write.ts 都用同一份文案与业务码）
import {
  ForbiddenException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  NEW_CUSTOMER_QUOTA_DISABLED_CODE,
  NEW_CUSTOMER_QUOTA_DISABLED_MESSAGE,
  NEW_CUSTOMER_QUOTA_EXHAUSTED_CODE,
  NEW_CUSTOMER_QUOTA_EXHAUSTED_MESSAGE,
} from './new-customer-quota.constants';

/**
 * 额度耗尽：C 端据此提示「联系商家」。
 *
 * 在建单事务里抛出时会让整笔事务回滚，因此调用方必须保证「订单落库 + 扣减」
 * 在同一事务内——扣不到额度就不能留下订单。
 */
export const buildQuotaExhaustedException = (): ForbiddenException =>
  new ForbiddenException({
    message: NEW_CUSTOMER_QUOTA_EXHAUSTED_MESSAGE,
    code: NEW_CUSTOMER_QUOTA_EXHAUSTED_CODE,
  });

/**
 * 功能未开放：`newCustomerQuota.enabled=false` 时，商家端与平台端的额度接口
 * （概览 / 档位 / 流水 / 充值下单 / 运营调额）统一抛这个异常。
 *
 * ⚠️ 不得用于 C 端链路：关闭期 C 端必须 100% 放行（闸门与扣减直接短路），
 * 绝不能因为功能下线而抛错拦住用户绑定手机号或下单。
 */
export const buildQuotaDisabledException = (): ServiceUnavailableException =>
  new ServiceUnavailableException({
    message: NEW_CUSTOMER_QUOTA_DISABLED_MESSAGE,
    code: NEW_CUSTOMER_QUOTA_DISABLED_CODE,
  });
