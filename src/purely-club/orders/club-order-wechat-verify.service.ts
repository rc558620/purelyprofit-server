/**
 * 服务订单「微信侧主动核对 + 补落账」。
 *
 * 服务订单的支付凭证存在 Redis 草稿里（无独立支付尝试表），
 * 但 out_trade_no 不是唯一的：按 `{orderNo}-P{nn}` 的下单链路每次取参都会换新单号，
 * 所以核对必须按「基准单号 + 全部尝试单号」逐笔回源 —— 只查基准单号会漏掉
 * 用户真正付款的那一笔，表现就是「钱扣了，订单一直待支付」。
 *
 * 只核对 pending / expired：paid 已终结，failed / cancelled 不可再支付；
 * expired 例外是因为「过期」按读取时刻判定，截止前付款、回调晚到的单仍是已付款。
 */
import { Injectable, Logger } from '@nestjs/common';
import type { ClubCurrentContext } from '../stores/club-stores.types';
import { ClubPrepayAttemptService } from '../payments/club-prepay-attempt.service';
import { ClubWechatVerifyService } from '../payments/club-wechat-verify.service';
import { ClubOrderServicePaymentService } from './club-order-service-payment.service';
import { ClubOrderServiceQueryService } from './club-order-service-query.service';
import type { ClubOrderStatusValue } from './club-order.types';

/**
 * 可核对状态。
 *
 * `expired` 也要核对：本地过期判据是「读草稿的时刻」，用户在截止前付款、
 * 回调又晚到时草稿已经过期；此时查单确认微信侧确实收到钱，仍要继续补落账
 * （落账侧对迟到回调有豁免，见 ClubOrderSettlementService.completePaidDraft）。
 * 不核对就只剩「钱收了、订单永远待支付」。
 */
const VERIFIABLE_STATUSES: readonly ClubOrderStatusValue[] = [
  'pending',
  'expired',
];

/**
 * 单次核对最多回源的尝试单号数。
 *
 * 尝试序号上限 99，全量逐一查微信会把商户查单接口打爆；
 * 实际上用户只会在最后一次（或接近最后一次）取参上完成支付，
 * 取最近若干笔即可覆盖，更早的漏笔仍由微信回调兜底。
 */
const MAX_VERIFY_ATTEMPTS = 4;

@Injectable()
export class ClubOrderWechatVerifyService {
  private readonly logger = new Logger(ClubOrderWechatVerifyService.name);

  constructor(
    private readonly clubOrderServiceQueryService: ClubOrderServiceQueryService,
    private readonly clubOrderServicePaymentService: ClubOrderServicePaymentService,
    private readonly clubWechatVerifyService: ClubWechatVerifyService,
    private readonly clubPrepayAttemptService: ClubPrepayAttemptService,
  ) {}

  /**
   * 回微信侧核对服务订单，确认已支付则补落账。
   *
   * @returns true 表示本次确实补了落账（调用方据此决定是否需要重查）
   */
  async verifyAndSettle(
    currentContext: ClubCurrentContext,
    orderId: string,
  ): Promise<boolean> {
    const draft = await this.clubOrderServiceQueryService.getServiceDraft(
      currentContext,
      orderId,
    );

    if (!VERIFIABLE_STATUSES.includes(draft.status)) {
      return false;
    }

    for (const outTradeNo of await this.resolveVerifyCandidates(
      draft.orderNo,
    )) {
      const verified = await this.clubWechatVerifyService.confirmPaidOnWechat({
        scope: 'service',
        storeId: draft.storeId,
        outTradeNo,
        expectedAmountFen: draft.amountFen,
      });

      if (!verified) continue;

      await this.clubOrderServicePaymentService.confirmOrderPaidByCallback(
        draft.orderNo,
        { ...verified, callbackReceivedAtMs: Date.now() },
      );
      return true;
    }

    return false;
  }

  /**
   * 待核对的商户单号：先试最近下发的尝试单号，最后用基准单号兜底。
   *
   * 基准单号必须保留：历史订单（未启用尝试后缀）仍在用它付款，
   * 而尝试单号集合存在 Redis 里、可能被淘汰。
   */
  private async resolveVerifyCandidates(
    baseOrderNo: string,
  ): Promise<string[]> {
    const attemptNos = (
      await this.clubPrepayAttemptService.listAttemptOrderNos(baseOrderNo)
    ).slice(0, MAX_VERIFY_ATTEMPTS);

    if (attemptNos.length === 0) return [baseOrderNo];
    if (attemptNos.includes(baseOrderNo)) return attemptNos;
    return [...attemptNos, baseOrderNo];
  }
}
