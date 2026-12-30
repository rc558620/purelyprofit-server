import { ConflictException, Injectable } from '@nestjs/common';
import {
  CLUB_SELF_ORDERING_ERROR_CODE,
  clubSelfOrderingError,
} from './club-self-ordering.errors';
import { Prisma } from '@prisma/client';
import type {
  PayableOrder,
  SettlePaidOrderParams,
} from './club-self-ordering-payment.types';
import { ClubSelfOrderingSessionBridgeService } from './club-self-ordering-session-bridge.service';
import {
  CLUB_CHANNEL_BALANCE,
  CLUB_CHANNEL_WECHAT,
  isBalancePaymentChannel,
} from '../payments/club-payment-channels.constants';

/**
 * 自助下单支付落账服务：只有线上支付成功的订单才在这里写入房账。
 * 余额 / 微信回调 / 主动查单补账 / 开发态确认全部共用同一个 settlePaidOrder，
 * 保证「扣款（或确认已扣款）+ 严格扣库存 + 入房账 + 订单置已支付」同一结局。
 */
@Injectable()
export class ClubSelfOrderingPaymentSettlementService {
  constructor(
    private readonly sessionBridge: ClubSelfOrderingSessionBridgeService,
  ) {}

  /**
   * 订单落账（必须在事务内调用）：
   * 1. 先锁空间会话行并校验 active（与结账锁顺序一致，避免死锁；会话已结整单回滚）
   * 2. 乐观锁 + paymentStatus 条件 CAS 把订单置为已支付（CAS 失败直接抛错，不写明细）
   * 3. upsert 支付尝试流水与余额流水（余额渠道）
   * 4. 写 SpaceSessionItem 入房账并严格扣减库存（库存不足抛错，余额扣减一并回滚）
   * 广播不在事务内发，由 PaymentService 在事务提交后调 notifier.broadcastOrderPaid。
   */
  async settlePaidOrder(
    tx: Prisma.TransactionClient,
    order: PayableOrder,
    params: SettlePaidOrderParams,
  ): Promise<void> {
    const paidAt = new Date();
    const paidChannel = isBalancePaymentChannel(params.channel)
      ? CLUB_CHANNEL_BALANCE
      : CLUB_CHANNEL_WECHAT;

    await this.sessionBridge.lockActiveSessionForSelfOrder(tx, order.sessionId);

    const updated = await tx.selfOrder.updateMany({
      where: {
        id: order.id,
        version: order.version,
        paymentStatus: 'unpaid',
      },
      data: {
        paymentStatus: 'paid',
        paidAmount: order.payableAmount,
        paidAt,
        version: { increment: 1 },
      },
    });
    if (updated.count === 0) {
      throw new ConflictException(
        clubSelfOrderingError(
          CLUB_SELF_ORDERING_ERROR_CODE.STATUS_ORDER_STATE_CHANGED,
          '订单状态已变化，请刷新后重试',
        ),
      );
    }

    await tx.selfOrderPaymentAttempt.upsert({
      where: { merchantPaymentNo: params.merchantPaymentNo },
      create: {
        orderId: order.id,
        paymentChannel: params.channel,
        merchantPaymentNo: params.merchantPaymentNo,
        amountFen: order.payableAmount,
        status: 'succeeded',
        transactionId: params.transactionId ?? null,
      },
      update: {
        status: 'succeeded',
        ...(params.transactionId
          ? { transactionId: params.transactionId }
          : {}),
      },
    });

    if (params.balanceTransaction) {
      await tx.selfOrderBalanceTransaction.upsert({
        where: { orderId_type: { orderId: order.id, type: 'payment' } },
        create: {
          orderId: order.id,
          customerId: params.balanceTransaction.customerId,
          amount: params.balanceTransaction.amount,
          type: 'payment',
        },
        update: {},
      });
    }

    await this.sessionBridge.appendPaidItemsToSession(tx, {
      sessionId: order.sessionId,
      orderNo: order.orderNo,
      sourceChannel: paidChannel,
      items: order.items.map((item) => ({
        id: item.id,
        productId: item.productId,
        productName: item.productName,
        categoryName: item.categoryName,
        salePrice: item.salePrice,
        costPrice: item.costPrice,
        quantity: item.quantity,
        specSignature: item.specSignature ?? null,
        specNames: (item.specs ?? []).map(
          (spec) => spec.specOptionNameSnapshot,
        ),
      })),
    });
  }
}
