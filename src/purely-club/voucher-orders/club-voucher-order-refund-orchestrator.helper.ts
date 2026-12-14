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
  releaseRefundSlot,
  settleRefundTerminal,
} from './club-voucher-order-refund-settlement.helper';
import { assertVoucherRefundable } from './club-voucher-order-refund-eligibility.helper';
import { buildRefundNo } from './club-voucher-order-refund-result.helper';
import { startWechatRefund } from './club-voucher-order-wechat-refund.helper';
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

  assertVoucherRefundable(order);

  // 余额支付没有远程出款，占位与终态可以合并在一个事务里，失败即整体回滚
  if (isBalancePaymentChannel(order.paymentChannel)) {
    await settleBalanceRefund(deps, run);
    return;
  }

  await startWechatRefund(deps, run);
}

/** 余额渠道：占位与终态合成一个事务 */
async function settleBalanceRefund(
  deps: RefundOrchestrationDeps,
  run: RefundRun,
): Promise<void> {
  await settleRefundTerminal(deps.prisma, run.order, {
    orderId: run.order.id,
    orderNo: run.order.orderNo,
    paidAmountFen: run.order.paidAmountFen,
    channel: 'balance',
    refundNo: run.refundNo,
    rejectBy: run.options.rejectBy,
    slotClaimed: false,
    conflict: run.options.conflict,
  });
  logger.log(
    `${run.options.logLabel}: orderNo=${run.order.orderNo}, refundNo=${run.refundNo}, 金额=${run.order.paidAmountFen}分, 渠道=balance`,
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

  // 余额渠道无外部出款，占位残留只会来自历史数据，直接补齐终态即可
  const channel = isBalancePaymentChannel(run.order.paymentChannel)
    ? 'balance'
    : 'wechat';

  if (channel === 'wechat') {
    await assertInterruptedRefundSettled(deps, run);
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
 * 异常/未知状态保留占位：与收敛服务一致，释放占位会让券重新可核销，
 * 而渠道侧的钱可能已经在异常流程或已出款，必须留给人工或下一次收敛。
 */
async function assertInterruptedRefundSettled(
  deps: RefundOrchestrationDeps,
  run: RefundRun,
): Promise<void> {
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

  // CLOSED / NOT_FOUND：渠道明确未出款，释放占位并清掉拒单归因
  if (current.status === 'CLOSED' || current.status === 'NOT_FOUND') {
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
}
