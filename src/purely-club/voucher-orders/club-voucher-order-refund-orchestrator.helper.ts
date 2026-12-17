// 团购券退款编排入口：中断恢复 + 余额渠道直落 + 微信渠道派发
//
// 从 club-voucher-order-refund.service.ts 抽出的原因：
//  1. 编排链路占原文件近三分之一行数，新增渠道分支会继续突破 400 行质量门；
//  2. 「先占位、再出款、最后落终态」的顺序本身就是资金安全口径的一部分，
//     独立成文件才能被单独审阅（回归用例见 club-voucher-order-refund.publish.spec.ts）。
//
// 微信渠道细节在 club-voucher-order-wechat-refund.helper.ts，
// 资格裁决在 club-voucher-order-refund-eligibility.helper.ts，
// 事务落库在 club-voucher-order-refund-settlement.helper.ts，
// 账目回补（积分 / 库存 / 余额 / 等级）在 club-voucher-order-refund-restore.helper.ts。
import { BadRequestException, Logger } from '@nestjs/common';
import type { ClubVoucherOrder } from '@prisma/client';
import { isBalancePaymentChannel } from '../payments/club-payment-channels.constants';
import {
  CLUB_VOUCHER_ERROR_CODE,
  clubVoucherError,
} from './club-voucher-orders.errors';
import {
  CLUB_VOUCHER_REFUND_FAILED_MESSAGE,
  CLUB_VOUCHER_REFUND_PROCESSING_MESSAGE,
  CLUB_VOUCHER_REFUND_UNKNOWN_MESSAGE,
} from './club-voucher-orders.constants';
import {
  canReleaseRefundSlotAfterChannelClosed,
  releaseRefundSlot,
  settleRefundTerminal,
} from './club-voucher-order-refund-settlement.helper';
import { assertVoucherRefundable } from './club-voucher-order-refund-eligibility.helper';
import { buildRefundNo } from './club-voucher-order-refund-result.helper';
import {
  startWechatRefund,
  startWechatRefundWithClaimedSlot,
} from './club-voucher-order-wechat-refund.helper';
import { publishVoucherRefundStateChanged } from './club-voucher-refund-realtime.helper';
import type {
  RefundOrchestrationDeps,
  RefundRun,
  RefundSettlementOptions,
} from './club-voucher-order-refund.types';

const logger = new Logger('ClubVoucherOrderRefundOrchestrator');

/**
 * 退款编排入口。
 *
 * 顺序固定为「先占位、再出款、最后落终态」：
 * 反过来的话，微信已出款而本地占位失败时，券仍可开台/核销，钱券两失。
 */
export async function runRefundSettlement(
  deps: RefundOrchestrationDeps,
  order: ClubVoucherOrder,
  options: RefundSettlementOptions,
): Promise<void> {
  const run: RefundRun = {
    order,
    refundNo: buildRefundNo(order.orderNo),
    options,
  };

  // 上次退款中断（占位已写入但未落终态）：先按渠道终态补齐。
  // 这里刻意不看有效期——钱可能已经出款，拒绝补齐会让订单永远停在「退款中」。
  if (order.refundNo !== null) {
    await resumeRefund(deps, run);
    return;
  }

  assertVoucherRefundable(order, {
    allowUserVerifiedUsed: options.allowUserVerifiedUsed === true,
  });

  // 余额支付与实付 0 元订单没有远程出款，占位与终态可以合并在一个事务里，
  // 失败即整体回滚（0 元微信订单绝不能向微信发 0 分退款请求）
  if (isLocalRefundOrder(order)) {
    await settleLocalRefund(deps, run);
    return;
  }

  await startWechatRefund(deps, run);
}

/** 无外部渠道出款的退款：余额渠道或实付 0 元订单 */
function isLocalRefundOrder(order: ClubVoucherOrder): boolean {
  return (
    isBalancePaymentChannel(order.paymentChannel) || order.paidAmountFen <= 0
  );
}

/** 本地落终态渠道：余额渠道记 balance，零元微信订单保留微信支付方式口径 */
function resolveLocalRefundChannel(
  order: ClubVoucherOrder,
): 'balance' | 'wechat' {
  return isBalancePaymentChannel(order.paymentChannel) ? 'balance' : 'wechat';
}

/** 本地渠道：占位与终态合成一个事务（余额 / 零元订单） */
async function settleLocalRefund(
  deps: RefundOrchestrationDeps,
  run: RefundRun,
): Promise<void> {
  const channel = resolveLocalRefundChannel(run.order);
  await settleRefundTerminal(deps.prisma, run.order, {
    orderId: run.order.id,
    orderNo: run.order.orderNo,
    paidAmountFen: run.order.paidAmountFen,
    channel,
    refundNo: run.refundNo,
    rejectBy: run.options.rejectBy,
    slotClaimed: false,
    conflict: run.options.conflict,
  });
  logger.log(
    `${run.options.logLabel}: orderNo=${run.order.orderNo}, refundNo=${run.refundNo}, 金额=${run.order.paidAmountFen}分, 渠道=${channel}`,
  );
}

/** 中断恢复：占位已存在时，先查单确认终态，只有 SUCCESS 才落「已退款」 */
async function resumeRefund(
  deps: RefundOrchestrationDeps,
  run: RefundRun,
): Promise<void> {
  // 已有占位说明上一次中断：先广播「处理中」，让两端页面立刻进入只读态
  publishVoucherRefundStateChanged(
    deps.realtimeService,
    run.order,
    'refunding',
  );

  // 余额 / 零元订单无外部出款，占位残留直接补齐终态即可；无需查微信/补发
  const channel = resolveLocalRefundChannel(run.order);
  const localRefund = isLocalRefundOrder(run.order);

  if (!localRefund) {
    const settledByWechat = await resolveInterruptedWechatRefund(deps, run);
    if (settledByWechat) {
      return;
    }
  }

  await settleRefundTerminal(deps.prisma, run.order, {
    orderId: run.order.id,
    orderNo: run.order.orderNo,
    paidAmountFen: run.order.paidAmountFen,
    channel,
    refundNo: run.refundNo,
    rejectBy: run.options.rejectBy,
    slotClaimed: true,
    conflict: run.options.conflict,
  });
  logger.log(
    `${run.options.logLabel}（中断补齐）: orderNo=${run.order.orderNo}, refundNo=${run.refundNo}, 渠道=${channel}`,
  );
}

/**
 * 中断退款查单裁决。
 *
 * - ABNORMAL / UNKNOWN 保留占位：释放占位会让券重新可核销，钱可能已出款；
 * - NOT_FOUND 是上次请求未到达微信：必须用原 refundNo 补发退款，绝不释放占位
 *   （否则过期撤销退款的占位会被清掉，补偿任务跳过，最终券过期且款未退）；
 * - CLOSED 明确未出款，才释放占位并清掉拒单归因；
 * - SUCCESS 由调用方继续落终态；补发成功已落终态时返回 true 避免二次落账。
 */
async function resolveInterruptedWechatRefund(
  deps: RefundOrchestrationDeps,
  run: RefundRun,
): Promise<boolean> {
  const current = await deps.wechatRefundService.queryRefund({
    storeId: run.order.storeId,
    orderNo: run.order.orderNo,
    refundNo: run.refundNo,
  });

  if (current.status === 'ABNORMAL' || current.status === 'UNKNOWN') {
    logger.error(
      `中断退款渠道状态未确定，保留占位等待核对: orderNo=${run.order.orderNo}, refundNo=${run.refundNo}, 渠道状态=${current.status}`,
    );
    throw new BadRequestException(
      clubVoucherError(
        CLUB_VOUCHER_ERROR_CODE.STATUS_ORDER_PROCESSING,
        CLUB_VOUCHER_REFUND_UNKNOWN_MESSAGE,
      ),
    );
  }

  if (current.status === 'NOT_FOUND') {
    logger.warn(
      `中断退款查无退款单，使用原退款单号补发: orderNo=${run.order.orderNo}, refundNo=${run.refundNo}`,
    );
    // startWechatRefundWithClaimedSlot 成功会直接落终态（并保留 rejectBy 归因），
    // PROCESSING/UNKNOWN/CLOSED 会抛错或释放占位，行为与首次退款一致。
    await startWechatRefundWithClaimedSlot(deps, run);
    return true;
  }

  // CLOSED：渠道明确未出款，但过期券释放占位只会变成「已过期且未退款」，
  // 必须保留占位交人工/补偿继续核对；仅有效期内券释放占位并清掉拒单归因。
  if (current.status === 'CLOSED') {
    if (!canReleaseRefundSlotAfterChannelClosed(run.order)) {
      logger.error(
        `中断退款已关闭但券已过期，保留占位待人工核对: orderNo=${run.order.orderNo}, refundNo=${run.refundNo}`,
      );
      throw new BadRequestException(
        clubVoucherError(
          CLUB_VOUCHER_ERROR_CODE.STATUS_ORDER_PROCESSING,
          CLUB_VOUCHER_REFUND_UNKNOWN_MESSAGE,
        ),
      );
    }
    await releaseRefundSlot(deps.prisma, run.order.id, run.refundNo);
    publishVoucherRefundStateChanged(
      deps.realtimeService,
      run.order,
      'pending',
    );
    logger.error(
      `中断退款确认未成功，已释放占位: orderNo=${run.order.orderNo}, refundNo=${run.refundNo}, 渠道状态=${current.status}`,
    );
    throw new BadRequestException(
      clubVoucherError(
        CLUB_VOUCHER_ERROR_CODE.STATUS_REFUND_NOT_ALLOWED,
        CLUB_VOUCHER_REFUND_FAILED_MESSAGE,
      ),
    );
  }

  if (current.status !== 'SUCCESS') {
    throw new BadRequestException(
      clubVoucherError(
        CLUB_VOUCHER_ERROR_CODE.STATUS_ORDER_PROCESSING,
        CLUB_VOUCHER_REFUND_PROCESSING_MESSAGE,
      ),
    );
  }

  return false;
}
