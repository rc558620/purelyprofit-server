/**
 * 购卡订单超时安全关单编排。
 *
 * 与充值超时关单同一资金红线：本地翻转 closed 之前必须先关闭微信侧预下单。
 * 购卡单存在多个 `{orderNo}-P{nn}` 尝试单号及历史基准单号，必须逐个确认不可支付：
 * - 任一候选返回 `paid`（微信 `ORDERPAID`）→ 不关本地，立即查单补落账；
 * - 任一候选关单结果未知（网络/5xx/未知错误码）→ 整单保持 `unpaid` 告警并重试；
 * - 全部候选返回 `closed` → 走带 `status='unpaid'` 前置条件的本地关单，避免覆盖并发落账。
 */
import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { AlertService } from '../../shared/alert/alert.service';
import { ClubWechatTransactionService } from '../payments/club-wechat-transaction.service';
import { ClubWechatVerifyService } from '../payments/club-wechat-verify.service';
import {
  CLUB_BATCH_DEFAULT_CONCURRENCY,
  runClubBatchWithConcurrency,
} from '../shared/club-batch-concurrency.helper';
import {
  closeExpiredUnpaidOrders as closeExpiredUnpaidOrdersLocally,
  MEMBER_CARD_ORDER_CLOSE_GRACE_MINUTES,
} from '../../purely-profit/member/cards/member-card-order-expiry.writer';
import {
  buildCardWechatOrderCandidates,
  ClubCardAttemptNoService,
} from './club-card-attempt-no.service';
import { ClubCardSettlementService } from './club-card-settlement.service';
import type { ClubWechatVerifiedPayment } from '../payments/club-wechat-verify.service';
import {
  alertCardDuplicatePayment,
  isClubCardPurchaseLimitError,
} from './club-card-payment-guard.helper';

/** 单次触发最多处理的到期订单数：控制请求内微信关单调用时延，未处理批次下次触发继续 */
const CLOSE_BATCH_SIZE = 20;

export interface CloseCardOrderExpiryParams {
  storeId?: number;
  orderId?: number;
  now: Date;
}

interface DueCardOrder {
  id: number;
  orderNo: string;
  storeId: number;
  amount: number;
  prepayAttemptNos: string[];
}

@Injectable()
export class ClubCardOrderExpirationService {
  private readonly logger = new Logger(ClubCardOrderExpirationService.name);
  /** 进程内后台关单在途标记：防止高频轮询/翻页对同一门店或订单并发叠加关单批次 */
  private readonly inFlightBackgroundKeys = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly transactionService: ClubWechatTransactionService,
    private readonly wechatVerifyService: ClubWechatVerifyService,
    private readonly settlementService: ClubCardSettlementService,
    private readonly attemptNoService: ClubCardAttemptNoService,
    private readonly alertService: AlertService,
  ) {}

  /**
   * 安全关闭范围内「已过支付窗口 + 宽限期」的未支付购卡订单，返回本次实际关闭条数。
   * 单笔失败只保持该单 unpaid 并告警，不阻断同批其它订单或列表查询。
   */
  async closeExpiredUnpaidOrders(
    params: CloseCardOrderExpiryParams,
  ): Promise<number> {
    if (params.storeId === undefined && params.orderId === undefined) {
      throw new Error('closeExpiredUnpaidOrders 必须指定 storeId 或 orderId');
    }

    try {
      const cutoff = new Date(
        params.now.getTime() - MEMBER_CARD_ORDER_CLOSE_GRACE_MINUTES * 60_000,
      );
      const dueOrders = await this.prisma.memberCardOrder.findMany({
        where: {
          status: 'unpaid',
          expiresAt: { lt: cutoff },
          ...(params.storeId === undefined ? {} : { storeId: params.storeId }),
          ...(params.orderId === undefined ? {} : { id: params.orderId }),
        },
        orderBy: { expiresAt: 'asc' },
        take: CLOSE_BATCH_SIZE,
        select: {
          id: true,
          orderNo: true,
          storeId: true,
          amount: true,
          prepayAttemptNos: true,
        },
      });

      const closedIds: number[] = [];
      await runClubBatchWithConcurrency(
        dueOrders,
        async (order) => {
          if (await this.closeOneOrderSafely(order, params.now)) {
            closedIds.push(order.id);
          }
        },
        CLUB_BATCH_DEFAULT_CONCURRENCY,
      );
      return closedIds.length;
    } catch (error: unknown) {
      // 外层扫描失败（含代码先发布、prepay_attempt_nos 迁移未执行的 P2022 窗口）
      // 只记录日志并返回 0，绝不向只读列表/查单接口抛 500。
      this.logger.error(
        `购卡超时关单批次扫描失败（保持本地状态不影响查询）: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return 0;
    }
  }

  /**
   * 非阻塞触发后台安全关单（供订单列表 / 查单等读接口使用）。
   *
   * 立即返回，不等待微信外部关单 HTTP，避免外部接口 8s 超时 × 多波次把读请求拖到数十秒；
   * 同 key 已有后台批次在跑时直接跳过，避免 500ms 轮询反复叠加批次。
   */
  scheduleBackgroundClose(params: {
    storeId?: number;
    orderId?: number;
  }): void {
    const key =
      params.orderId !== undefined
        ? `order:${params.orderId}`
        : `store:${params.storeId}`;
    if (this.inFlightBackgroundKeys.has(key)) {
      return;
    }

    this.inFlightBackgroundKeys.add(key);
    void this.runBackgroundClose(key, params);
  }

  private async runBackgroundClose(
    key: string,
    params: { storeId?: number; orderId?: number },
  ): Promise<void> {
    try {
      await this.closeExpiredUnpaidOrders({ ...params, now: new Date() });
    } catch (error: unknown) {
      this.logger.error(
        `后台购卡关单任务异常 key=${key}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    } finally {
      this.inFlightBackgroundKeys.delete(key);
    }
  }

  /** 关闭一笔订单的全部微信候选单号，全部不可支付后才条件更新本地 closed */
  private async closeOneOrderSafely(
    order: DueCardOrder,
    now: Date,
  ): Promise<boolean> {
    try {
      const attemptNos =
        await this.attemptNoService.listAllAttemptOrderNos(order);
      const candidates = buildCardWechatOrderCandidates(
        attemptNos,
        order.orderNo,
      );
      const paidCandidates: string[] = [];

      for (const candidate of candidates) {
        const result = await this.transactionService.closeOrder({
          storeId: order.storeId,
          orderNo: candidate,
        });
        if (result === 'paid') {
          paidCandidates.push(candidate);
        }
      }

      if (paidCandidates.length > 0) {
        await this.settlePaidCandidates(order, paidCandidates);
        return false;
      }

      const closedCount = await closeExpiredUnpaidOrdersLocally(this.prisma, {
        orderId: order.id,
        now,
      });
      if (closedCount > 0) {
        this.logger.log(
          `购卡订单 ${order.orderNo} 微信候选单全部关闭，本地已置 closed`,
        );
      }
      return closedCount > 0;
    } catch (error: unknown) {
      if (isClubCardPurchaseLimitError(error)) {
        // 已扣款但因超限购拒绝落账：落账侧已发精准人工退款告警，这里不再误报「超时关单失败」
        this.logger.warn(
          `购卡订单 orderNo=${order.orderNo} 已扣款但触发超限购拦截，保持 unpaid 待人工退款，不重复关单告警`,
        );
        return false;
      }
      const reason = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `购卡超时关单未完成 orderNo=${order.orderNo} storeId=${order.storeId}，保持 unpaid 等待重试: ${reason}`,
      );
      await this.alertService.send({
        level: 'error',
        title: '购卡订单超时关单失败',
        content: `orderNo=${order.orderNo} storeId=${order.storeId} 原因=${reason}，订单保持 unpaid`,
        suppressKey: `card-close-failed:${order.orderNo}`,
      });
      return false;
    }
  }

  /** 微信侧已支付：核对全部返回 ORDERPAID 的候选，补落账首笔并对额外多收流水告警 */
  private async settlePaidCandidates(
    order: DueCardOrder,
    paidCandidates: readonly string[],
  ): Promise<void> {
    const verifiedList: ClubWechatVerifiedPayment[] = [];
    for (const outTradeNo of paidCandidates) {
      const verified = await this.wechatVerifyService.confirmPaidOnWechat({
        scope: 'card',
        storeId: order.storeId,
        outTradeNo,
        expectedAmountFen: order.amount,
        force: true,
      });
      if (verified) {
        verifiedList.push(verified);
      }
    }

    const first = verifiedList[0];
    if (!first) {
      this.logger.error(
        `购卡订单 ${order.orderNo} 关单返回 ORDERPAID 但未能取得可落账快照，保持 unpaid 等待回调/重试`,
      );
      return;
    }

    await this.settlementService.settlePaidOrder(order.id, order.amount, first);
    this.logger.warn(
      `购卡订单 ${order.orderNo} 关单时发现已支付，已核对补落账（transactionId=${first.transactionId}）`,
    );
    // 若多个微信尝试单都被用户付过钱：除落账一笔外，其余流水必须告警人工退款（同一流水只告警一次）
    const seenTransactionIds = new Set<string>([first.transactionId]);
    for (const extra of verifiedList.slice(1)) {
      if (seenTransactionIds.has(extra.transactionId)) {
        continue;
      }
      seenTransactionIds.add(extra.transactionId);
      await alertCardDuplicatePayment(this.alertService, this.logger, {
        orderNo: order.orderNo,
        settledTransactionId: first.transactionId,
        duplicateTransactionId: extra.transactionId,
      });
    }
  }
}
