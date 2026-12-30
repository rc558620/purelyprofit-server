import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import {
  CLUB_SELF_ORDERING_ERROR_CODE,
  clubSelfOrderingError,
} from './club-self-ordering.errors';
import { PrismaService, TX_TIMEOUT_MEDIUM } from '../../prisma/prisma.service';
import type { AuthenticatedUser } from '../../purely-profit/auth/strategies/jwt.strategy';
import type { ClubWechatPaymentParamsDto } from '../orders/dto/club-order.dto';
import type {
  ClubPaymentCallbackResult,
  ClubPaymentCallbackSettlementParams,
} from '../payments/club-payments.types';
import {
  assertClubPaymentAmountMatchesAllowZero,
  assertClubPaymentAmountsMatchAllowZero,
} from '../payments/club-payments.utils';
import { debitCustomerBalance } from '../payments/club-balance-settlement.utils';
import { ClubPaymentLockService } from '../payments/club-payment-lock.service';
import { ClubPaymentModeService } from '../payments/club-payment-mode.service';
import { ClubWechatJsapiService } from '../payments/club-wechat-jsapi.service';
import { ClubWechatOpenidService } from '../payments/club-wechat-openid.service';
import { ClubScanOrderingMarketingCustomerService } from '../scan-ordering/club-scan-ordering-marketing-customer.service';
import { ClubSelfOrderingPaymentNotifierService } from './club-self-ordering-payment-notifier.service';
import { ClubSelfOrderingPaymentRepository } from './club-self-ordering-payment.repository';
import { ClubSelfOrderingPaymentSettlementService } from './club-self-ordering-payment-settlement.service';
import { SelfOrderStockSettleError } from './club-self-ordering-session-bridge.service';
import type { WechatCallbackSettleInput } from './club-self-ordering-payment.types';
import { SpaceSessionLivePreviewPublisherService } from '../../purely-profit/operations/spaces/space-session-live-preview-publisher.service';
import {
  CLUB_CHANNEL_MARKETING_BALANCE,
  CLUB_CHANNEL_WECHAT_JSAPI,
} from '../payments/club-payment-channels.constants';
import { createMerchantPaymentNo } from './club-self-ordering.utils';

/** 分布式锁键：与订单维度保持一致，支付发起与回调落账共用同一把锁 */
const buildOrderLockKey = (orderId: number): string => `self-order:${orderId}`;

/**
 * 自助下单支付服务：只有支付成功（余额同步 / 微信回调 / 查单补账 / 测试确认）才落账入房账。
 * 同一订单锁 self-order:{orderId} 内串行处理发起支付与落账，保证资金与房账原子一致。
 */
@Injectable()
export class ClubSelfOrderingPaymentService {
  private readonly logger = new Logger(ClubSelfOrderingPaymentService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly clubPaymentModeService: ClubPaymentModeService,
    private readonly paymentLockService: ClubPaymentLockService,
    private readonly wechatJsapiService: ClubWechatJsapiService,
    private readonly marketingCustomerService: ClubScanOrderingMarketingCustomerService,
    private readonly paymentRepository: ClubSelfOrderingPaymentRepository,
    private readonly settlementService: ClubSelfOrderingPaymentSettlementService,
    private readonly notifier: ClubSelfOrderingPaymentNotifierService,
    private readonly clubWechatOpenidService: ClubWechatOpenidService,
    private readonly livePreviewPublisher: SpaceSessionLivePreviewPublisherService,
  ) {}

  /**
   * 余额支付（锁内幂等）：锁内重读订单，若已支付（超时重试/双击并发）直接返回已支付摘要，不重复扣款；
   * 未支付则同事务条件扣储值 + 严格扣库存 + 写房账 + CAS 置已支付。
   */
  async createBalancePayment(
    user: AuthenticatedUser,
    orderId: number,
  ): Promise<Record<string, unknown>> {
    const settledSessionId = await this.paymentLockService.withOrderLock(
      buildOrderLockKey(orderId),
      async (): Promise<number | null> => {
        const order = await this.paymentRepository.loadOrderForBalancePayment(
          user,
          orderId,
        );
        if (order.paymentStatus === 'paid') {
          return null;
        }
        const customer =
          await this.marketingCustomerService.resolveActiveCustomer(
            order.storeId,
            user.id,
          );
        await this.prisma.$transaction(
          async (tx) => {
            await debitCustomerBalance(tx, {
              customerId: customer.id,
              storeId: order.storeId,
              balancePaidFen: order.payableAmount,
              requireActive: true,
              buildInsufficientError: () =>
                new ConflictException('储值余额不足'),
            });
            await this.settlementService.settlePaidOrder(tx, order, {
              channel: CLUB_CHANNEL_MARKETING_BALANCE,
              merchantPaymentNo: `BAL-${order.orderNo}`,
              balanceTransaction: {
                customerId: customer.id,
                amount: order.payableAmount,
              },
            });
          },
          { timeout: TX_TIMEOUT_MEDIUM },
        );
        return order.sessionId;
      },
    );

    const summaryPromise = this.paymentRepository.findOrderSummary(
      user,
      orderId,
    );
    if (settledSessionId === null) {
      return summaryPromise;
    }

    // 扣款事务已提交：返回给前端的订单摘要回读与商家广播/房账预览并行执行；
    // 推送类后置动作失败只记日志不外抛，避免「钱已扣但接口 500、前端误报支付失败」
    const [summary] = await Promise.all([
      summaryPromise,
      this.runBalancePaidNotificationsSafely(orderId, settledSessionId),
    ]);
    return summary;
  }

  /** 余额支付落账后的非资金副作用：彼此并行，异常降级为 error 日志 */
  private async runBalancePaidNotificationsSafely(
    orderId: number,
    sessionId: number,
  ): Promise<void> {
    const results = await Promise.allSettled([
      this.notifier.broadcastOrderPaid(orderId),
      this.livePreviewPublisher.publishForSession(sessionId, { force: true }),
    ]);
    for (const result of results) {
      if (result.status === 'rejected') {
        this.logger.error(
          `[自助下单] 余额支付已落账但后置推送失败 orderId=${orderId} sessionId=${sessionId}: ` +
            (result.reason instanceof Error
              ? result.reason.message
              : String(result.reason)),
        );
      }
    }
  }

  /**
   * 微信支付发起（锁内预检与占位）：在订单锁内回收过期尝试、拦截在途重复发起并写入 paying 尝试，
   * 释放锁后再调微信 JSAPI 下单（避免远程 IO 拉长事务/锁占用；paying 状态已能阻止并发重复发起）。
   */
  async createWechatPayment(
    user: AuthenticatedUser,
    orderId: number,
    openid?: string,
  ): Promise<{
    merchantPaymentNo: string;
    paymentParams?: ClubWechatPaymentParamsDto;
  }> {
    const { storeId, payableAmount, merchantPaymentNo, resolvedOpenid } =
      await this.paymentLockService.withOrderLock(
        buildOrderLockKey(orderId),
        async () => {
          const order = await this.paymentRepository.loadPayableOrder(
            user,
            orderId,
          );
          await this.paymentRepository.expireStaleInFlightAttempts(orderId);
          if (await this.paymentRepository.hasInFlightAttempt(orderId)) {
            throw new ConflictException(
              clubSelfOrderingError(
                CLUB_SELF_ORDERING_ERROR_CODE.STATUS_PAYMENT_IN_FLIGHT,
                '支付请求正在处理中，请勿重复发起',
              ),
            );
          }
          const resolved = await this.clubWechatOpenidService.resolveOpenid(
            user.id,
            openid,
          );
          const attemptNo = createMerchantPaymentNo(order.orderNo);
          await this.paymentRepository.createAttempt({
            orderId: order.id,
            merchantPaymentNo: attemptNo,
            amountFen: order.payableAmount,
            status: resolved ? 'paying' : 'pending',
          });
          return {
            storeId: order.storeId,
            payableAmount: order.payableAmount,
            merchantPaymentNo: attemptNo,
            resolvedOpenid: resolved,
          };
        },
      );

    if (!resolvedOpenid) {
      return { merchantPaymentNo, paymentParams: undefined };
    }

    try {
      const paymentParams =
        await this.wechatJsapiService.createJsapiPaymentParams({
          storeId,
          orderNo: merchantPaymentNo,
          description: `自助下单 ${merchantPaymentNo}`,
          amountFen: payableAmount,
          openid: resolvedOpenid,
        });
      await this.paymentRepository.markAttemptCreated(merchantPaymentNo);
      return { merchantPaymentNo, paymentParams };
    } catch (error) {
      await this.paymentRepository.markAttemptFailed(
        merchantPaymentNo,
        error instanceof Error ? error.message.slice(0, 200) : '微信下单失败',
      );
      throw error;
    }
  }

  /** 开发态确认支付：不扣余额，直接落账；生产环境禁用 */
  async confirmPaidForDevelopment(
    user: AuthenticatedUser,
    orderId: number,
  ): Promise<Record<string, unknown>> {
    const manualConfirmPaidAllowed =
      await this.clubPaymentModeService.isManualConfirmPaidAllowed();
    if (!manualConfirmPaidAllowed) {
      throw new ForbiddenException(
        clubSelfOrderingError(
          CLUB_SELF_ORDERING_ERROR_CODE.RULE_MANUAL_CONFIRM_DISABLED,
          '当前环境未开启手动确认支付，请通过支付回调驱动落账',
        ),
      );
    }

    let settled = false;
    let sessionId = 0;
    await this.paymentLockService.withOrderLock(
      buildOrderLockKey(orderId),
      async () => {
        const order = await this.paymentRepository.loadOrderForBalancePayment(
          user,
          orderId,
        );
        if (order.paymentStatus === 'paid') return;
        sessionId = order.sessionId;
        await this.prisma.$transaction(
          async (tx) => {
            await this.paymentRepository.markInFlightAttemptsSucceeded(
              tx,
              orderId,
              `dev-${order.orderNo}`,
            );
            await this.settlementService.settlePaidOrder(tx, order, {
              channel: CLUB_CHANNEL_WECHAT_JSAPI,
              merchantPaymentNo: `DEV-${order.orderNo}`,
            });
          },
          { timeout: TX_TIMEOUT_MEDIUM },
        );
        settled = true;
      },
    );

    if (settled) {
      await this.notifier.broadcastOrderPaid(orderId);
      await this.livePreviewPublisher.publishForSession(sessionId, {
        force: true,
      });
    }
    return this.paymentRepository.findOrderSummary(user, orderId);
  }

  /**
   * 微信支付回调落账：金额校验 → 订单锁 → 事务内二次校验 → 幂等短路 → 落账。
   * 若订单已通过其它渠道支付、房间已结账、或确定性库存/商品不可用导致落账回滚：
   * 流水照常记成功并写清 transactionId 与「待人工退款」原因（正常返回让微信停止重投），
   * 绝不重复入房账或把资金悬挂到重试耗尽；瞬时系统异常继续上抛交由队列重试。
   */
  async confirmOrderPaidByCallback(
    merchantPaymentNo: string,
    params: ClubPaymentCallbackSettlementParams,
  ): Promise<ClubPaymentCallbackResult> {
    const repo = this.paymentRepository;
    const attempt =
      await repo.findAttemptByMerchantPaymentNo(merchantPaymentNo);
    if (!attempt) {
      throw new NotFoundException(
        clubSelfOrderingError(
          CLUB_SELF_ORDERING_ERROR_CODE.RESOURCE_PAYMENT_ATTEMPT_NOT_FOUND,
          '自助下单支付流水不存在',
        ),
      );
    }
    assertClubPaymentAmountMatchesAllowZero(
      attempt.amountFen,
      params.amountFen,
    );
    const input: WechatCallbackSettleInput = {
      attemptId: attempt.id,
      orderId: attempt.orderId,
      merchantPaymentNo,
      params,
    };
    const { orderId } = input;

    let settledSessionId: number | null = null;
    await this.paymentLockService.withOrderLock(
      buildOrderLockKey(orderId),
      async (): Promise<void> => {
        try {
          settledSessionId = await this.prisma.$transaction(
            (tx) => this.executeWechatCallbackTx(tx, input),
            { timeout: TX_TIMEOUT_MEDIUM },
          );
        } catch (error: unknown) {
          if (!(error instanceof SelfOrderStockSettleError)) throw error;
          await this.markStockSettleFailureForRefundReview(input, error);
        }
      },
    );

    if (settledSessionId !== null) {
      await this.notifier.broadcastOrderPaid(orderId);
      await this.livePreviewPublisher.publishForSession(settledSessionId, {
        force: true,
      });
    }
    return {
      orderNo: await repo.findOrderNo(orderId),
      orderType: 'self_ordering',
      status: 'paid',
    };
  }

  /** 落账事务体：二次校验金额与状态；冲突分支只更新支付尝试，不改订单主状态 */
  private async executeWechatCallbackTx(
    tx: Prisma.TransactionClient,
    input: WechatCallbackSettleInput,
  ): Promise<number | null> {
    const repo = this.paymentRepository;
    const { attemptId, orderId } = input;
    const { amountFen, transactionId } = input.params;
    const { paymentAttempt, order } = await repo.loadSettlementContext(
      tx,
      attemptId,
      orderId,
    );
    if (!paymentAttempt || !order) {
      throw new NotFoundException(
        clubSelfOrderingError(
          CLUB_SELF_ORDERING_ERROR_CODE.RESOURCE_ORDER_OR_ATTEMPT_NOT_FOUND,
          '自助下单订单或支付流水不存在',
        ),
      );
    }
    assertClubPaymentAmountsMatchAllowZero(amountFen, [
      paymentAttempt.amountFen,
      order.payableAmount,
    ]);
    const alreadySettled =
      paymentAttempt.status === 'succeeded' &&
      order.paymentStatus === 'paid' &&
      Boolean(paymentAttempt.transactionId);
    if (alreadySettled) return null;

    if (order.paymentStatus !== 'unpaid') {
      return this.markRefundReviewInTx(tx, input, {
        reason: '订单已通过其他方式支付成功，此笔重复收款待人工退款',
        logText: `[自助下单] 重复扣款待人工退款 orderNo=${order.orderNo} merchantPaymentNo=${input.merchantPaymentNo} transactionId=${transactionId ?? ''}`,
      });
    }
    const status = await repo.lockSessionStatusForPayment(tx, order.sessionId);
    if (status !== 'active') {
      return this.markRefundReviewInTx(tx, input, {
        reason: '空间会话已结账无法入房账，顾客已付款待人工退款',
        logText: `[自助下单] 会话已结账微信已扣款待人工退款 orderNo=${order.orderNo} sessionId=${order.sessionId} transactionId=${transactionId ?? ''}`,
      });
    }
    await this.settlementService.settlePaidOrder(tx, order, {
      channel: CLUB_CHANNEL_WECHAT_JSAPI,
      merchantPaymentNo: input.merchantPaymentNo,
      transactionId,
    });
    return order.sessionId;
  }

  /** 事务内标记待人工退款并打错误日志；返回 null 供落账事务正常结束 */
  private async markRefundReviewInTx(
    tx: Prisma.TransactionClient,
    input: WechatCallbackSettleInput,
    entry: { reason: string; logText: string },
  ): Promise<null> {
    await this.paymentRepository.markAttemptSucceededForRefundReview(
      tx,
      input.attemptId,
      input.params.transactionId,
      entry.reason,
    );
    this.logger.error(entry.logText);
    return null;
  }

  /**
   * 确定性库存失败补偿（原事务已回滚、仍在订单锁内）：独立事务只把支付尝试
   * 标记 succeeded + 待退款原因，绝不触碰 selfOrder；余额路径不走此方法。
   */
  private async markStockSettleFailureForRefundReview(
    input: WechatCallbackSettleInput,
    cause: SelfOrderStockSettleError,
  ): Promise<void> {
    const repo = this.paymentRepository;
    const { attemptId, orderId, merchantPaymentNo, params } = input;
    const txid = params.transactionId;
    const reason = `商品库存不足/商品不可用，微信已扣款未入房账，待人工退款（${cause.message.slice(0, 200)}）`;
    await repo.markRefundReviewInNewTransaction(attemptId, txid, reason);
    const orderNo = await repo.findOrderNo(orderId);
    this.logger.error(
      `[自助下单] 库存扣减失败微信已扣款待人工退款 orderNo=${orderNo} merchantPaymentNo=${merchantPaymentNo} transactionId=${txid ?? ''} 原因=${reason}`,
    );
  }
}
