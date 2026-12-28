/**
 * 扫码点餐「关本地单前，先让微信预下单不可支付」的共用安全闸门。
 *
 * 充值 / 购卡同一条资金红线：
 * - 全部候选单号返回 `closed`（含微信侧不存在 / 已关闭 / 门店未配收款）→ 才允许本地关单；
 * - 任一候选返回 `paid`（ORDERPAID）→ 绝不本地取消，按具体单号回源微信强核对并补落账；
 * - 任一候选关单抛异常（网络 / 5xx / 未知错误码）→ 结果未知，本地保持未支付、不释放库存，告警等待重试。
 *
 * 本文件只做事务外编排，严禁把其中的远程调用放进 Prisma 事务。
 */
import type { Logger } from '@nestjs/common';
import { isBalancePaymentChannel } from '../payments/club-payment-channels.constants';
import {
  CLUB_BATCH_DEFAULT_CONCURRENCY,
  runClubBatchWithConcurrency,
} from '../shared/club-batch-concurrency.helper';
import type { ClubWechatTransactionService } from '../payments/club-wechat-transaction.service';
import type { ClubWechatVerifyService } from '../payments/club-wechat-verify.service';
import type { AlertService } from '../../shared/alert/alert.service';
import type { ClubScanOrderingPaymentService } from './club-scan-ordering-payment.service';

export interface WechatCloseTargetOrder {
  id: number;
  storeId: number;
  orderNo?: string | null;
  payableAmount?: number | null;
}

export interface WechatCloseTargetAttempt {
  merchantPaymentNo: string;
  amount?: number;
  paymentChannel?: string | null;
}

export interface WechatBatchCloseTargetAttempt extends WechatCloseTargetAttempt {
  orderId: number;
}

export interface WechatPreCloseDeps {
  transactionService: Pick<ClubWechatTransactionService, 'closeOrder'>;
  wechatVerifyService: Pick<ClubWechatVerifyService, 'confirmPaidOnWechat'>;
  paymentService: Pick<
    ClubScanOrderingPaymentService,
    'confirmOrderPaidByCallback'
  >;
  alertService: Pick<AlertService, 'send'>;
  logger: Logger;
}

export type WechatPreCloseOutcome =
  | { kind: 'closed' }
  | { kind: 'paid'; paidOrderNos: string[] }
  | { kind: 'failed'; reason: string };

/** 微信 out_trade_no 仅允许数字/大小写字母/_/-/|/*，剔除订单号中的 # 等非法字符。 */
export const toWechatTradeNoBase = (orderNo: string): string =>
  orderNo.replace(/[^A-Za-z0-9_\-|*]/g, '');

const errorReason = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * 收集该订单可能下发给微信的全部商户单号（去重）：
 * 主单号（含原始 orderNo 与剔除非法字符后的历史形态）+ 非余额支付尝试的全部 merchantPaymentNo。
 * 不过滤尝试状态：已 failed / closed 的尝试也可能因「下单超时但微信已受理」而真实存在于微信侧。
 */
export function buildWechatCloseCandidates(
  order: WechatCloseTargetOrder,
  attempts: readonly WechatCloseTargetAttempt[],
): string[] {
  const candidates = new Set<string>();
  const push = (value: string | null | undefined): void => {
    const trimmed = value?.trim();
    if (trimmed) candidates.add(trimmed);
  };

  push(order.orderNo);
  if (order.orderNo) push(toWechatTradeNoBase(order.orderNo));
  for (const attempt of attempts) {
    if (isBalancePaymentChannel(attempt.paymentChannel)) continue;
    push(attempt.merchantPaymentNo);
  }
  return [...candidates];
}

/** 微信关单失败：记录 error 日志并发送防刷屏告警；告警异常不影响主流程。 */
export async function reportWechatCloseFailure(
  deps: WechatPreCloseDeps,
  order: WechatCloseTargetOrder,
  candidate: string,
  reason: string,
): Promise<void> {
  deps.logger.error(
    `扫码点餐微信关单失败 orderId=${order.id} orderNo=${order.orderNo ?? ''} ` +
      `storeId=${order.storeId} 微信单号=${candidate}，本地保持未支付与库存占用: ${reason}`,
  );
  try {
    await deps.alertService.send({
      level: 'error',
      title: '扫码点餐微信预下单关单失败',
      content:
        `orderId=${order.id} orderNo=${order.orderNo ?? ''} storeId=${order.storeId} ` +
        `微信单号=${candidate} 原因=${reason}，订单保持未支付且不释放库存，稍后重试`,
      suppressKey: `scan-order-wechat-close-failed:${order.id}`,
    });
  } catch (alertError: unknown) {
    deps.logger.error(
      `扫码点餐关单告警发送异常 orderId=${order.id}: ${errorReason(alertError)}`,
    );
  }
}

async function settleOnePaidCandidate(
  deps: WechatPreCloseDeps,
  order: WechatCloseTargetOrder,
  attempts: readonly WechatCloseTargetAttempt[],
  outTradeNo: string,
): Promise<void> {
  const attempt = attempts.find(
    (item) => item.merchantPaymentNo === outTradeNo,
  );
  const expectedAmountFen = attempt?.amount ?? order.payableAmount ?? 0;
  try {
    const verified = await deps.wechatVerifyService.confirmPaidOnWechat({
      scope: 'scan-ordering',
      storeId: order.storeId,
      outTradeNo,
      expectedAmountFen,
      force: true,
    });
    if (!verified) {
      deps.logger.warn(
        `扫码点餐微信关单返回 ORDERPAID 但查单未确认 SUCCESS，保持未支付等待回调/重试 orderId=${order.id} outTradeNo=${outTradeNo}`,
      );
      return;
    }
    await deps.paymentService.confirmOrderPaidByCallback(outTradeNo, {
      ...verified,
      callbackReceivedAtMs: Date.now(),
    });
    deps.logger.warn(
      `扫码点餐关单时发现已支付（${outTradeNo}），已核对补落账 orderId=${order.id}`,
    );
  } catch (error: unknown) {
    const reason = errorReason(error);
    deps.logger.error(
      `扫码点餐 ORDERPAID 补落账异常 orderId=${order.id} outTradeNo=${outTradeNo}: ${reason}`,
    );
    try {
      await deps.alertService.send({
        level: 'error',
        title: '扫码点餐关单发现已支付但补落账失败',
        content: `orderId=${order.id} storeId=${order.storeId} outTradeNo=${outTradeNo} 原因=${reason}，已保持本地未取消`,
        suppressKey: `scan-order-wechat-settle-failed:${order.id}`,
      });
    } catch (alertError: unknown) {
      deps.logger.error(
        `扫码点餐补落账告警发送异常 orderId=${order.id}: ${errorReason(alertError)}`,
      );
    }
  }
}

/** 对 ORDERPAID 的具体商户单号逐个强核对（跳过 3s 节流）并走统一支付落账入口。 */
export async function settlePaidWechatCandidates(
  deps: WechatPreCloseDeps,
  order: WechatCloseTargetOrder,
  attempts: readonly WechatCloseTargetAttempt[],
  paidOrderNos: readonly string[],
): Promise<void> {
  for (const outTradeNo of paidOrderNos) {
    await settleOnePaidCandidate(deps, order, attempts, outTradeNo);
  }
}

/**
 * 本地关单前逐个关闭全部微信候选预下单。
 * 遇到异常或 ORDERPAID 时，只要最终非全量 `closed`，调用方就绝不能执行本地取消。
 */
export async function closeScanOrderWechatPrepay(
  deps: WechatPreCloseDeps,
  order: WechatCloseTargetOrder,
  attempts: readonly WechatCloseTargetAttempt[],
): Promise<WechatPreCloseOutcome> {
  const candidates = buildWechatCloseCandidates(order, attempts);
  if (candidates.length === 0) return { kind: 'closed' };

  const paidOrderNos: string[] = [];
  let failure: { candidate: string; reason: string } | null = null;
  for (const candidate of candidates) {
    try {
      const result = await deps.transactionService.closeOrder({
        storeId: order.storeId,
        orderNo: candidate,
      });
      if (result === 'paid') paidOrderNos.push(candidate);
    } catch (error: unknown) {
      failure = { candidate, reason: errorReason(error) };
      break;
    }
  }

  if (paidOrderNos.length > 0) {
    await settlePaidWechatCandidates(deps, order, attempts, paidOrderNos);
  }
  if (failure) {
    await reportWechatCloseFailure(
      deps,
      order,
      failure.candidate,
      failure.reason,
    );
    return { kind: 'failed', reason: failure.reason };
  }
  if (paidOrderNos.length > 0) {
    return { kind: 'paid', paidOrderNos };
  }
  return { kind: 'closed' };
}

/**
 * 批量场景：有限并发逐单关闭微信候选预下单，返回可本地关单的订单 ID 集合。
 * 单笔异常只跳过该单并告警，绝不抛异常中断整批。
 */
export async function filterWechatClosableOrderIds(
  deps: WechatPreCloseDeps,
  orders: readonly WechatCloseTargetOrder[],
  attempts: readonly WechatBatchCloseTargetAttempt[],
): Promise<Set<number>> {
  const attemptsByOrder = new Map<number, WechatCloseTargetAttempt[]>();
  for (const attempt of attempts) {
    const list = attemptsByOrder.get(attempt.orderId) ?? [];
    list.push(attempt);
    attemptsByOrder.set(attempt.orderId, list);
  }

  const eligibleIds = new Set<number>();
  await runClubBatchWithConcurrency(
    orders,
    async (order) => {
      try {
        const outcome = await closeScanOrderWechatPrepay(
          deps,
          order,
          attemptsByOrder.get(order.id) ?? [],
        );
        if (outcome.kind === 'closed') eligibleIds.add(order.id);
      } catch (error: unknown) {
        await reportWechatCloseFailure(
          deps,
          order,
          order.orderNo ?? '',
          errorReason(error),
        );
      }
    },
    CLUB_BATCH_DEFAULT_CONCURRENCY,
  );
  return eligibleIds;
}
