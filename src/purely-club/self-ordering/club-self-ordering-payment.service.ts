import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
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
import { SpaceSessionLivePreviewPublisherService } from '../../purely-profit/operations/spaces/space-session-live-preview-publisher.service';
import {
  CLUB_CHANNEL_MARKETING_BALANCE,
  CLUB_CHANNEL_WECHAT_JSAPI,
} from '../payments/club-payment-channels.constants';
import { createMerchantPaymentNo } from './club-self-ordering.utils';

/** 分布式锁键：与订单维度保持一致，落账与回调共用同一把锁 */
const buildOrderLockKey = (orderId: number): string => `self-order:${orderId}`;

/**
 * 自助下单支付服务
 *
 * 三条支付路径共用同一套落账逻辑（ClubSelfOrderingPaymentSettlementService）：
 * - 余额支付：同步扣减储值余额后落账
 * - 微信支付：仅创建支付尝试，真实落账由支付回调驱动
 * - 开发态确认：不扣余额，直接落账（营业执照/商户号未就绪时用于打通流程，生产禁用）
 *
 * 落账的关键动作是「订单置为已支付」+「商品行写入空间会话账单」，两者在同一事务内。
 * 持久化细节交给 ClubSelfOrderingPaymentRepository，事务提交后的通知交给
 * ClubSelfOrderingPaymentNotifierService，本类只编排流程与状态机。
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

  /** 余额支付：扣减储值余额并落账 */
  async createBalancePayment(
    user: AuthenticatedUser,
    orderId: number,
  ): Promise<Record<string, unknown>> {
    const order = await this.paymentRepository.loadPayableOrder(user, orderId);
    const customer = await this.marketingCustomerService.resolveActiveCustomer(
      order.storeId,
      user.id,
    );

    let settled = false;
    await this.paymentLockService.withOrderLock(
      buildOrderLockKey(orderId),
      () =>
        this.prisma.$transaction(
          async (tx) => {
            // 条件扣减：靠 balance >= 应付额 的原子条件避免「先查后判」的并发超扣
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
            settled = true;
          },
          { timeout: TX_TIMEOUT_MEDIUM },
        ),
    );
    if (settled) await this.notifier.broadcastOrderPaid(orderId);
    if (settled) {
      // 事务已提交：自助下单商品已入空间账单，推送最新实时预览
      await this.livePreviewPublisher.publishForSession(order.sessionId, {
        force: true,
      });
    }

    return this.paymentRepository.findOrderSummary(user, orderId);
  }

  /**
   * 微信支付：创建支付尝试并返回拉起支付的参数
   *
   * openid 显式传入优先，未传则按 userId 回查 users.wechat_openid；
   * 仍解析不到时不下单，paymentParams 返回 undefined。
   * 注意 confirm-paid 兜底在生产已禁用，此分支在生产等同支付不可用。
   */
  async createWechatPayment(
    user: AuthenticatedUser,
    orderId: number,
    openid?: string,
  ): Promise<{
    merchantPaymentNo: string;
    paymentParams?: ClubWechatPaymentParamsDto;
  }> {
    const order = await this.paymentRepository.loadPayableOrder(user, orderId);

    // 回收过期在途尝试：避免用户放弃收银台后同订单无法重试
    await this.paymentRepository.expireStaleInFlightAttempts(orderId);
    if (await this.paymentRepository.hasInFlightAttempt(orderId)) {
      throw new ConflictException(
        clubSelfOrderingError(
          CLUB_SELF_ORDERING_ERROR_CODE.STATUS_PAYMENT_IN_FLIGHT,
          '支付请求正在处理中，请勿重复发起',
        ),
      );
    }

    const resolvedOpenid = await this.clubWechatOpenidService.resolveOpenid(
      user.id,
      openid,
    );

    const merchantPaymentNo = createMerchantPaymentNo(order.orderNo);
    await this.paymentRepository.createAttempt({
      orderId: order.id,
      merchantPaymentNo,
      amountFen: order.payableAmount,
      status: resolvedOpenid ? 'paying' : 'pending',
    });

    if (!resolvedOpenid) {
      return { merchantPaymentNo, paymentParams: undefined };
    }

    try {
      const paymentParams =
        await this.wechatJsapiService.createJsapiPaymentParams({
          storeId: order.storeId,
          orderNo: merchantPaymentNo,
          description: `自助下单 ${order.orderNo}`,
          amountFen: order.payableAmount,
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
    // 资金安全闸门：与通用 confirm-paid 同口径，只有测试模式才允许跳过真实扣款。
    // 生产环境恒为 false，切到真实模式后同样不可用。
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

    const order = await this.paymentRepository.loadPayableOrder(user, orderId);

    let settled = false;
    await this.paymentLockService.withOrderLock(
      buildOrderLockKey(orderId),
      () =>
        this.prisma.$transaction(
          async (tx) => {
            // 把在途的支付尝试一并置为成功，避免残留 pending 记录
            await this.paymentRepository.markInFlightAttemptsSucceeded(
              tx,
              orderId,
              `dev-${order.orderNo}`,
            );

            await this.settlementService.settlePaidOrder(tx, order, {
              channel: CLUB_CHANNEL_WECHAT_JSAPI,
              merchantPaymentNo: `DEV-${order.orderNo}`,
            });
            settled = true;
          },
          { timeout: TX_TIMEOUT_MEDIUM },
        ),
    );
    if (settled) await this.notifier.broadcastOrderPaid(orderId);
    if (settled) {
      // 事务已提交：自助下单商品已入空间账单，推送最新实时预览
      await this.livePreviewPublisher.publishForSession(order.sessionId, {
        force: true,
      });
    }

    return this.paymentRepository.findOrderSummary(user, orderId);
  }

  /**
   * 微信支付回调落账（由 ClubPaymentCallbackDispatchService 按 SF 前缀路由进来）
   *
   * 与扫码点餐同一套防护：金额预校验 → 分布式锁 → 事务内二次校验 → 幂等短路 → 落账。
   * 落账复用 settlePaidOrder，与余额支付 / 开发态确认完全一致：
   * 订单置为已支付 + 商品写入空间账单，两者在同一事务内。
   */
  async confirmOrderPaidByCallback(
    merchantPaymentNo: string,
    params: ClubPaymentCallbackSettlementParams,
  ): Promise<ClubPaymentCallbackResult> {
    const attempt =
      await this.paymentRepository.findAttemptByMerchantPaymentNo(
        merchantPaymentNo,
      );
    if (!attempt)
      throw new NotFoundException(
        clubSelfOrderingError(
          CLUB_SELF_ORDERING_ERROR_CODE.RESOURCE_PAYMENT_ATTEMPT_NOT_FOUND,
          '自助下单支付流水不存在',
        ),
      );
    // 锁前金额预校验：金额不符直接拒绝，避免无谓占用分布式锁
    // 允许 0 元：0 元订单只可能来自测试模式兜底落账，不经过微信收银台
    assertClubPaymentAmountMatchesAllowZero(
      attempt.amountFen,
      params.amountFen,
    );
    const { id: attemptId, orderId } = attempt;

    let settledNow = false;
    let settledSessionId: number | null = null;
    await this.paymentLockService.withOrderLock(
      buildOrderLockKey(orderId),
      () =>
        this.prisma.$transaction(
          async (tx) => {
            const { paymentAttempt, order } =
              await this.paymentRepository.loadSettlementContext(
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
            // 事务内二次校验：流水金额与订单应付金额都必须与回调一致
            assertClubPaymentAmountsMatchAllowZero(params.amountFen, [
              paymentAttempt.amountFen,
              order.payableAmount,
            ]);

            // 幂等：回调重复触发时直接返回，不重复落账、不重复写入空间账单
            if (
              paymentAttempt.status === 'succeeded' &&
              order.paymentStatus === 'paid'
            ) {
              return;
            }

            // 订单已取消却收到支付成功回调：
            // 事务正常提交（让微信停止重试），记录告警等待人工退款 —— 自助下单暂无自动退款服务（P2）
            if (order.status === 'cancelled') {
              this.logger.error(
                `[自助下单] ${order.orderNo} 已取消却收到支付成功回调，需人工退款 ` +
                  `transactionId=${params.transactionId}`,
              );
              await this.paymentRepository.markAttemptSucceededAwaitingRefund(
                tx,
                attemptId,
                params.transactionId,
              );
              return;
            }

            if (
              order.status !== 'pending_payment' ||
              order.paymentStatus !== 'unpaid'
            ) {
              throw new ConflictException(
                clubSelfOrderingError(
                  CLUB_SELF_ORDERING_ERROR_CODE.STATUS_ORDER_NOT_CONFIRMABLE,
                  '自助下单订单状态不允许确认支付',
                ),
              );
            }

            await this.settlementService.settlePaidOrder(tx, order, {
              channel: CLUB_CHANNEL_WECHAT_JSAPI,
              merchantPaymentNo,
              transactionId: params.transactionId,
            });
            settledNow = true;
            settledSessionId = order.sessionId;
          },
          { timeout: TX_TIMEOUT_MEDIUM },
        ),
    );

    if (settledNow) await this.notifier.broadcastOrderPaid(orderId);
    if (settledNow && settledSessionId !== null) {
      // 事务已提交：自助下单商品已入空间账单，推送最新实时预览
      await this.livePreviewPublisher.publishForSession(settledSessionId, {
        force: true,
      });
    }

    return {
      orderNo: await this.paymentRepository.findOrderNo(orderId),
      orderType: 'self_ordering',
      status: 'paid',
    };
  }
}
