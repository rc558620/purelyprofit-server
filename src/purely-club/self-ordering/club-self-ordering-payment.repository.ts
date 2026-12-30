import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  CLUB_SELF_ORDERING_ERROR_CODE,
  clubSelfOrderingError,
} from './club-self-ordering.errors';
import { Prisma } from '@prisma/client';
import { PrismaService, TX_TIMEOUT_MEDIUM } from '../../prisma/prisma.service';
import type { AuthenticatedUser } from '../../purely-profit/auth/strategies/jwt.strategy';
import { SELF_ORDER_PAYMENT_TIMEOUT_MS } from './club-self-ordering-order.service';
import {
  IN_FLIGHT_ATTEMPT_STATUSES,
  SELF_ORDER_ATTEMPT_TTL_MS,
  type PayableOrder,
} from './club-self-ordering-payment.types';
import { CLUB_CHANNEL_WECHAT_JSAPI } from '../payments/club-payment-channels.constants';

/** 支付尝试定位信息（回调按商户单号路由时用于找订单） */
export interface SelfOrderPaymentAttemptRef {
  id: number;
  orderId: number;
  amountFen: number;
  status: string;
}

/**
 * 自助下单支付仓储
 *
 * 收拢「待支付订单查询」与「支付尝试读写」两类持久化细节，
 * 让支付编排只关注流程与状态机，不再直接拼 Prisma 条件。
 */
@Injectable()
export class ClubSelfOrderingPaymentRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** 加载待支付订单（发起新支付用）：归属 + 未支付 + 超时校验；已支付抛 409 而非误报 404 */
  async loadPayableOrder(
    user: AuthenticatedUser,
    orderId: number,
  ): Promise<PayableOrder> {
    const order = await this.loadOwnedOrder(user, orderId);
    if (order.paymentStatus !== 'unpaid') {
      throw new ConflictException(
        clubSelfOrderingError(
          CLUB_SELF_ORDERING_ERROR_CODE.STATUS_ORDER_STATE_CHANGED,
          '订单已支付或状态已变化，请刷新后重试',
        ),
      );
    }
    this.assertPaymentNotExpired(order);
    return order;
  }

  /**
   * 加载余额支付订单（锁内重读用）：不筛 paymentStatus，让已支付订单能被识别并幂等返回。
   * 未支付单仍做 15 分钟超时校验；已支付单不再校验超时（已收款应返回成功摘要）。
   */
  async loadOrderForBalancePayment(
    user: AuthenticatedUser,
    orderId: number,
  ): Promise<PayableOrder> {
    const order = await this.loadOwnedOrder(user, orderId);
    if (order.paymentStatus === 'unpaid') {
      this.assertPaymentNotExpired(order);
    }
    return order;
  }

  private async loadOwnedOrder(
    user: AuthenticatedUser,
    orderId: number,
  ): Promise<PayableOrder> {
    const order = await this.prisma.selfOrder.findFirst({
      where: { id: orderId, clubUserId: user.id, deletedAt: null },
      include: { items: { include: { specs: true } } },
    });
    if (!order)
      throw new NotFoundException(
        clubSelfOrderingError(
          CLUB_SELF_ORDERING_ERROR_CODE.RESOURCE_ORDER_NOT_FOUND,
          '订单不存在',
        ),
      );
    return order;
  }

  private assertPaymentNotExpired(order: PayableOrder): void {
    if (
      Date.now() - order.createdAt.getTime() >
      SELF_ORDER_PAYMENT_TIMEOUT_MS
    ) {
      throw new ConflictException(
        clubSelfOrderingError(
          CLUB_SELF_ORDERING_ERROR_CODE.STATUS_ORDER_EXPIRED,
          '订单已超时，请重新下单',
        ),
      );
    }
  }

  /** 回读订单摘要（支付完成后的对外返回形态，不拉商品明细整行） */
  async findOrderSummary(
    user: AuthenticatedUser,
    orderId: number,
  ): Promise<Record<string, unknown>> {
    const order = await this.prisma.selfOrder.findFirst({
      where: { id: orderId, clubUserId: user.id, deletedAt: null },
      select: {
        id: true,
        orderNo: true,
        sessionId: true,
        spaceId: true,
        paymentStatus: true,
        payableAmount: true,
        paidAt: true,
        version: true,
      },
    });
    if (!order)
      throw new NotFoundException(
        clubSelfOrderingError(
          CLUB_SELF_ORDERING_ERROR_CODE.RESOURCE_ORDER_NOT_FOUND,
          '订单不存在',
        ),
      );
    return {
      id: order.id,
      orderNo: order.orderNo,
      sessionId: order.sessionId,
      spaceId: order.spaceId,
      paymentStatus: order.paymentStatus,
      payableAmount: order.payableAmount,
      paidAt: order.paidAt?.toISOString() ?? null,
      version: order.version,
    };
  }

  /** 按商户单号查支付尝试：支付回调以此定位订单与流水金额 */
  async findAttemptByMerchantPaymentNo(
    merchantPaymentNo: string,
  ): Promise<SelfOrderPaymentAttemptRef | null> {
    return this.prisma.selfOrderPaymentAttempt.findUnique({
      where: { merchantPaymentNo },
      select: { id: true, orderId: true, amountFen: true, status: true },
    });
  }

  /**
   * 事务内读取支付尝试与订单原文
   * 回调落账的金额二次校验、幂等短路、状态前置校验都基于这份快照
   */
  async loadSettlementContext(
    tx: Prisma.TransactionClient,
    attemptId: number,
    orderId: number,
  ): Promise<{
    paymentAttempt: {
      id: number;
      amountFen: number;
      status: string;
      transactionId?: string | null;
    } | null;
    order: PayableOrder | null;
  }> {
    const paymentAttempt = await tx.selfOrderPaymentAttempt.findUnique({
      where: { id: attemptId },
    });
    const order = await tx.selfOrder.findFirst({
      where: { id: orderId },
      include: { items: { include: { specs: true } } },
    });
    return { paymentAttempt, order };
  }

  /** 回收超时的在途尝试：避免用户放弃收银台后同订单无法重试 */
  async expireStaleInFlightAttempts(orderId: number): Promise<void> {
    await this.prisma.selfOrderPaymentAttempt.updateMany({
      where: {
        orderId,
        status: { in: IN_FLIGHT_ATTEMPT_STATUSES },
        createdAt: { lt: new Date(Date.now() - SELF_ORDER_ATTEMPT_TTL_MS) },
      },
      data: {
        status: 'failed',
        failureReason: '支付尝试超时，已允许重新发起',
      },
    });
  }

  /** 是否存在在途尝试：存在则拒绝重复发起支付 */
  async hasInFlightAttempt(orderId: number): Promise<boolean> {
    const attempt = await this.prisma.selfOrderPaymentAttempt.findFirst({
      where: { orderId, status: { in: IN_FLIGHT_ATTEMPT_STATUSES } },
      select: { id: true },
    });
    return Boolean(attempt);
  }

  /**
   * 创建支付尝试
   * openid 缺失时登记 pending（等待开发态兜底），否则登记 paying 后去微信下单
   */
  async createAttempt(params: {
    orderId: number;
    merchantPaymentNo: string;
    amountFen: number;
    status: 'pending' | 'paying';
  }): Promise<void> {
    await this.prisma.selfOrderPaymentAttempt.create({
      data: {
        orderId: params.orderId,
        paymentChannel: CLUB_CHANNEL_WECHAT_JSAPI,
        merchantPaymentNo: params.merchantPaymentNo,
        amountFen: params.amountFen,
        status: params.status,
      },
    });
  }

  /** 微信下单成功：paying → created */
  async markAttemptCreated(merchantPaymentNo: string): Promise<void> {
    await this.prisma.selfOrderPaymentAttempt.updateMany({
      where: { merchantPaymentNo, status: 'paying' },
      data: { status: 'created' },
    });
  }

  /** 微信下单失败：paying → failed，并记录截断后的失败原因 */
  async markAttemptFailed(
    merchantPaymentNo: string,
    failureReason: string,
  ): Promise<void> {
    await this.prisma.selfOrderPaymentAttempt.updateMany({
      where: { merchantPaymentNo, status: 'paying' },
      data: { status: 'failed', failureReason },
    });
  }

  /** 开发态确认支付：把在途尝试一并置为成功，避免残留 pending 记录 */
  async markInFlightAttemptsSucceeded(
    tx: Prisma.TransactionClient,
    orderId: number,
    transactionId: string,
  ): Promise<void> {
    await tx.selfOrderPaymentAttempt.updateMany({
      where: { orderId, status: { in: IN_FLIGHT_ATTEMPT_STATUSES } },
      data: { status: 'succeeded', transactionId },
    });
  }

  /** 事务内锁定空间会话行并读取状态（只加锁不改业务表，供异常资金分支分流） */
  async lockSessionStatusForPayment(
    tx: Prisma.TransactionClient,
    sessionId: number,
  ): Promise<string | null> {
    const rows = await tx.$queryRaw<Array<{ status: string }>>`
      SELECT status FROM space_sessions WHERE id = ${sessionId} FOR UPDATE
    `;
    return rows[0]?.status ?? null;
  }

  /**
   * 微信已扣款但订单已支付/会话已结无法入账：流水标记成功并留存 transactionId 与退款原因，
   * 事务正常提交让微信停止重投，供财务/客服按 transactionId 人工退款核对。
   */
  async markAttemptSucceededForRefundReview(
    tx: Prisma.TransactionClient,
    attemptId: number,
    transactionId: string | undefined,
    reason: string,
  ): Promise<void> {
    await tx.selfOrderPaymentAttempt.update({
      where: { id: attemptId },
      data: {
        status: 'succeeded',
        ...(transactionId ? { transactionId } : {}),
        failureReason: reason,
      },
    });
  }

  /**
   * 独立事务记录待人工退款：供原落账事务已整体回滚后的微信库存失败补偿调用。
   * 只更新 self_order_payment_attempt，绝不修改 self_orders 主状态。
   */
  async markRefundReviewInNewTransaction(
    attemptId: number,
    transactionId: string | undefined,
    reason: string,
  ): Promise<void> {
    await this.prisma.$transaction(
      (tx) =>
        this.markAttemptSucceededForRefundReview(
          tx,
          attemptId,
          transactionId,
          reason,
        ),
      { timeout: TX_TIMEOUT_MEDIUM },
    );
  }

  /** 读取订单号：支付回调返回值需要它 */
  async findOrderNo(orderId: number): Promise<string> {
    const order = await this.prisma.selfOrder.findUnique({
      where: { id: orderId },
      select: { orderNo: true },
    });
    return order?.orderNo ?? '';
  }
}
