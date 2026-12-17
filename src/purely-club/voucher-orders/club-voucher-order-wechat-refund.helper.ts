// 团购券微信退款编排：占位 → 发起退款 → 结果分派（落终态 / 保留占位 / 释放占位）
//
// 从 club-voucher-order-refund-orchestrator.helper.ts 拆出的原因：微信分支的状态机
// （SUCCESS / PROCESSING / ABNORMAL / UNKNOWN / CLOSED / NOT_FOUND）与余额渠道完全不同，
// 混在一个文件里会让「钱是否已经出款」这一判断散落在两百行之间。
//
// 核心不变式：
//   - 只有渠道确认 SUCCESS 才允许落终态；
//   - PROCESSING / NOT_FOUND / ABNORMAL / UNKNOWN / 请求异常一律保留占位
//     （宁可券不可用，不能钱券两失）；
//   - 只有渠道明确 CLOSED 且券仍在有效期内才释放占位。
import {
  BadRequestException,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import type { WechatRefundResult } from '../payments/club-wechat-refund.service';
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
  claimRefundSlot,
  releaseRefundSlot,
  settleRefundTerminal,
} from './club-voucher-order-refund-settlement.helper';
import { publishVoucherRefundStateChanged } from './club-voucher-refund-realtime.helper';
import type {
  RefundOrchestrationDeps,
  RefundRun,
} from './club-voucher-order-refund.types';

const logger = new Logger('ClubVoucherOrderWechatRefund');

/**
 * 退款受理后的补查次数与间隔。
 *
 * 微信常先返回 PROCESSING、几秒后才 SUCCESS。若直接抛「处理中」，
 * 用户侧会先看到退款失败/待接单，商家还能继续操作这张券，
 * 直到补偿任务（分钟级）才收敛 —— 这是最容易被投诉的窗口。
 */
const REFUND_PROCESSING_POLL_ATTEMPTS = 3;
const REFUND_PROCESSING_POLL_DELAY_MS = 1_000;

/** 微信渠道退款编排：占位成功后才发起退款 */
export async function startWechatRefund(
  deps: RefundOrchestrationDeps,
  run: RefundRun,
): Promise<void> {
  await claimRefundSlotOrThrow(deps, run);
  await startWechatRefundWithClaimedSlot(deps, run);
}

/**
 * 已占位后的微信退款继续执行：用于核销撤销过期券的回流退款
 * （关单事务已原子写入 refundNo 占位，对账条件与开台/核销互斥）。
 */
export async function startWechatRefundWithClaimedSlot(
  deps: RefundOrchestrationDeps,
  run: RefundRun,
): Promise<void> {
  // 占位即广播：商家端/顾客端据此立即把订单切到「退款处理中」并禁用操作，
  // 不能等渠道返回终态——微信可能几分钟才 SUCCESS，这段窗口是真实可操作风险。
  publishVoucherRefundStateChanged(
    deps.realtimeService,
    run.order,
    'refunding',
  );

  const result = await requestWechatRefund(deps, run);
  await applyWechatResult(deps, run, result);
}

/** 原子占位；抢不到说明已被并发退款 / 开台抢占，直接回冲突 */
async function claimRefundSlotOrThrow(
  deps: RefundOrchestrationDeps,
  run: RefundRun,
): Promise<void> {
  const claimed = await claimRefundSlot(
    deps.prisma,
    run.order.id,
    run.refundNo,
    run.options.rejectBy,
  );
  if (!claimed) {
    throw new BadRequestException(run.options.conflict);
  }
}

/** 发起退款并按需短轮询；任何异常都意味着「结果未知」，必须保留占位 */
async function requestWechatRefund(
  deps: RefundOrchestrationDeps,
  run: RefundRun,
): Promise<WechatRefundResult> {
  const { order, refundNo, options } = run;
  try {
    const accepted = await deps.wechatRefundService.requestRefund({
      storeId: order.storeId,
      orderNo: order.orderNo,
      refundNo,
      totalFen: order.paidAmountFen,
      refundFen: order.paidAmountFen,
      reason: options.reason,
    });
    // 微信常先回「受理中」再秒级完成：当场补查几次，
    // 让「钱已到账」和本地状态在同一请求内收敛，避免用户看到几分钟的假待接单。
    return await pollRefundUntilSettled(deps, accepted, run);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    logger.error(
      `团购券退款请求结果未知，保留退款占位等待核对: orderNo=${order.orderNo}, refundNo=${refundNo}, ${detail}`,
    );
    throw new InternalServerErrorException(
      clubVoucherError(
        CLUB_VOUCHER_ERROR_CODE.STATUS_ORDER_PROCESSING,
        CLUB_VOUCHER_REFUND_UNKNOWN_MESSAGE,
      ),
    );
  }
}

/** 渠道结果分派：只有 SUCCESS 允许落终态，其余分支各自决定占位去留 */
async function applyWechatResult(
  deps: RefundOrchestrationDeps,
  run: RefundRun,
  result: WechatRefundResult,
): Promise<void> {
  if (result.status === 'SUCCESS') {
    await settleWechatSuccess(deps, run, result);
    return;
  }
  if (result.status === 'PROCESSING' || result.status === 'NOT_FOUND') {
    holdForProcessing(run, result);
  }
  // ABNORMAL / UNKNOWN 一律保留占位：
  // - ABNORMAL 需要人工处理，释放占位会让券恢复可用，可能「钱在异常流程、券又被消费」；
  // - UNKNOWN 表示结果未知，把未确认当成未出款同样可能钱券两失。
  // 两者都交给补偿任务/退款回调继续收敛，与 ClubVoucherRefundConvergenceService 同口径。
  if (result.status === 'ABNORMAL' || result.status === 'UNKNOWN') {
    holdForManualCheck(run, result);
  }
  // 只有 CLOSED 才是渠道明确未出款（NOT_FOUND 可能是受理后尚未可查，不能释放占位）
  await releaseAndFail(deps, run, result);
}

/** SUCCESS：落终态并留成功日志 */
async function settleWechatSuccess(
  deps: RefundOrchestrationDeps,
  run: RefundRun,
  result: WechatRefundResult,
): Promise<void> {
  await settleRefundTerminal(deps.prisma, run.order, {
    orderId: run.order.id,
    orderNo: run.order.orderNo,
    paidAmountFen: run.order.paidAmountFen,
    channel: 'wechat',
    refundNo: run.refundNo,
    rejectBy: run.options.rejectBy,
    slotClaimed: true,
    conflict: run.options.conflict,
  });
  logger.log(
    `${run.options.logLabel}: orderNo=${run.order.orderNo}, refundNo=${run.refundNo}, 金额=${run.order.paidAmountFen}分, 渠道=wechat, 微信退款单=${result.refundId}`,
  );
}

/** 渠道仍在处理：保留占位，回「退款处理中」等重试查单 */
function holdForProcessing(run: RefundRun, result: WechatRefundResult): never {
  logger.warn(
    `团购券退款受理未完成，保持占位等待查单: orderNo=${run.order.orderNo}, refundNo=${run.refundNo}, 微信退款单=${result.refundId}`,
  );
  throw new BadRequestException(
    clubVoucherError(
      CLUB_VOUCHER_ERROR_CODE.STATUS_ORDER_PROCESSING,
      CLUB_VOUCHER_REFUND_PROCESSING_MESSAGE,
    ),
  );
}

/** 渠道状态异常/未知：保留占位交给人工或补偿，绝不臆断未出款 */
function holdForManualCheck(run: RefundRun, result: WechatRefundResult): never {
  logger.error(
    `团购券退款结果异常，保留占位等待人工/补偿核对: orderNo=${run.order.orderNo}, refundNo=${run.refundNo}, 渠道状态=${result.status}`,
  );
  throw new BadRequestException(
    clubVoucherError(
      CLUB_VOUCHER_ERROR_CODE.STATUS_ORDER_PROCESSING,
      CLUB_VOUCHER_REFUND_UNKNOWN_MESSAGE,
    ),
  );
}

/** 渠道明确未出款：释放占位 → 广播回退状态 → 报「退款未成功，可重试」 */
async function releaseAndFail(
  deps: RefundOrchestrationDeps,
  run: RefundRun,
  result: WechatRefundResult,
): Promise<never> {
  // 过期券（尤其过期撤销退款任务）释放占位后只会变成「已过期且未退款」，
  // 必须保留占位交给补偿/人工继续核对。
  if (!canReleaseRefundSlotAfterChannelClosed(run.order)) {
    logger.error(
      `团购券退款已关闭但券已过期，保留占位待人工核对: orderNo=${run.order.orderNo}, refundNo=${run.refundNo}, 渠道状态=${result.status}`,
    );
    throw new BadRequestException(
      clubVoucherError(
        CLUB_VOUCHER_ERROR_CODE.STATUS_ORDER_PROCESSING,
        CLUB_VOUCHER_REFUND_UNKNOWN_MESSAGE,
      ),
    );
  }

  await releaseRefundSlot(deps.prisma, run.order.id, run.refundNo);
  // 占位释放＝券恢复可用：广播回退状态，否则页面会一直停在「退款处理中」
  publishVoucherRefundStateChanged(deps.realtimeService, run.order, 'pending');
  logger.error(
    `团购券退款未成功，已释放占位: orderNo=${run.order.orderNo}, refundNo=${run.refundNo}, 渠道状态=${result.status}`,
  );
  throw new BadRequestException(
    clubVoucherError(
      CLUB_VOUCHER_ERROR_CODE.STATUS_REFUND_NOT_ALLOWED,
      CLUB_VOUCHER_REFUND_FAILED_MESSAGE,
    ),
  );
}

/**
 * 渠道回「受理中」时的短轮询：最多补查 {@link REFUND_PROCESSING_POLL_ATTEMPTS} 次。
 *
 * 补查失败不改变结论（仍是处理中），直接返回当前结果交给补偿任务，
 * 绝不因为一次查单异常就释放占位或臆断成功。
 */
async function pollRefundUntilSettled(
  deps: RefundOrchestrationDeps,
  initial: WechatRefundResult,
  run: RefundRun,
): Promise<WechatRefundResult> {
  let result = initial;

  for (
    let attempt = 0;
    attempt < REFUND_PROCESSING_POLL_ATTEMPTS && result.status === 'PROCESSING';
    attempt += 1
  ) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, REFUND_PROCESSING_POLL_DELAY_MS);
    });
    try {
      const next = await deps.wechatRefundService.queryRefund({
        storeId: run.order.storeId,
        orderNo: run.order.orderNo,
        refundNo: run.refundNo,
      });
      // 已受理 PROCESSING 后短时间查不到（NOT_FOUND）属于渠道状态尚未可查，
      // 不能当成未出款释放占位；保持处理中继续轮询/交给补偿任务。
      result =
        next.status === 'NOT_FOUND'
          ? { ...result, status: 'PROCESSING' }
          : next;
    } catch (error) {
      logger.warn(
        `退款补查失败，保持占位交给补偿任务: orderNo=${run.order.orderNo}, refundNo=${run.refundNo}, reason=${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return result;
    }
  }

  return result;
}
