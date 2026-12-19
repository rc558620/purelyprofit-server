// 团购券可退资格裁决：只回答「这笔单能不能退」，不碰渠道、不碰事务
//
// 从 club-voucher-order-refund.service.ts 抽出的原因：退款编排（占位 / 出款 / 终态）
// 与资格裁决混在一处时，改一个退款规则需要通读整条资金链路；
// 独立成纯函数后，规则本身可以被单点审阅与补齐。
import { BadRequestException } from '@nestjs/common';
import type { ClubVoucherOrder } from '@prisma/client';
import {
  CLUB_VOUCHER_ERROR_CODE,
  clubVoucherError,
} from './club-voucher-orders.errors';
import {
  CLUB_VOUCHER_REFUND_EXPIRED_MESSAGE,
  CLUB_VOUCHER_REFUND_NOT_ALLOWED_MESSAGE,
  CLUB_VOUCHER_REFUND_USED_SCAN_ORDER_MESSAGE,
  CLUB_VOUCHER_REFUND_USED_SESSION_MESSAGE,
} from './club-voucher-orders.constants';

/**
 * 可退状态校验（用户端与商家端共用同一口径）：
 * - pending：可退；
 * - used 且顾客仅自助核销（verifyAt 有值）、未绑定扫码点餐单/开台会话：可退；
 * - 餐饮券 used 但非顾客自助核销（历史/店员核销，无 verifyAt）：不可退；
 * - 已绑定扫码点餐单、已绑定开台会话、已过期：不可退。
 *
 * 过期券不可退：expiresAt 已到但尚未被惰性翻转的单（用户从未打开过列表/详情）同样拒绝，
 * 否则同一张券会「看过详情页就不能退、没看过就能退」，退款资格不确定。
 */
export function assertVoucherRefundable(order: ClubVoucherOrder): void {
  // 顾客自助核销（verifyAt 有值、未绑定任何消费凭证）：核销后未履约仍可退
  const isUserVerifiedUsed = order.status === 'used' && order.verifyAt != null;
  // 已绑定餐饮扫码点餐单的券绝不可再退款，不能因 usedSessionId 为空放行；
  // 餐饮 used 若非顾客自助核销（历史/商家核销）同样禁止退款
  if (
    order.usedScanOrderId != null ||
    (order.usage === 'scan_ordering' &&
      order.status === 'used' &&
      !isUserVerifiedUsed)
  ) {
    throw new BadRequestException(
      clubVoucherError(
        CLUB_VOUCHER_ERROR_CODE.STATUS_REFUND_USED_SCAN_ORDER,
        CLUB_VOUCHER_REFUND_USED_SCAN_ORDER_MESSAGE,
      ),
    );
  }
  // 已绑定开台会话的 used 券绝不可退款
  if (order.status === 'used' && order.usedSessionId !== null) {
    throw new BadRequestException(
      clubVoucherError(
        CLUB_VOUCHER_ERROR_CODE.STATUS_REFUND_USED_SESSION,
        CLUB_VOUCHER_REFUND_USED_SESSION_MESSAGE,
      ),
    );
  }
  if (order.status !== 'pending' && order.status !== 'used') {
    throw new BadRequestException(
      clubVoucherError(
        CLUB_VOUCHER_ERROR_CODE.STATUS_REFUND_NOT_ALLOWED,
        CLUB_VOUCHER_REFUND_NOT_ALLOWED_MESSAGE,
      ),
    );
  }
  if (order.expiresAt && order.expiresAt < new Date()) {
    throw new BadRequestException(
      clubVoucherError(
        CLUB_VOUCHER_ERROR_CODE.RULE_REFUND_EXPIRED,
        CLUB_VOUCHER_REFUND_EXPIRED_MESSAGE,
      ),
    );
  }
}
