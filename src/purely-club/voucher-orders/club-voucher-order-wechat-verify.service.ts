/**
 * 团购券订单「微信侧主动核对 + 补落账」。
 *
 * 团购券的 out_trade_no 就是订单号（orderNo 唯一键），金额取 paidAmountFen。
 * 只核对 unpaid：pending / used / refunded / expired 都已落账或已终结。
 */
import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CLUB_CHANNEL_BALANCE } from '../payments/club-payment-channels.constants';
import { ClubWechatTransactionService } from '../payments/club-wechat-transaction.service';
import { ClubWechatVerifyService } from '../payments/club-wechat-verify.service';
import { ClubVoucherOrderPaymentService } from './club-voucher-order-payment.service';
import { releaseVoucherOrderReservation } from './club-voucher-unpaid-release.helper';
import {
  CLUB_VOUCHER_ERROR_CODE,
  clubVoucherError,
} from './club-voucher-orders.errors';
import { CLUB_VOUCHER_ORDER_NOT_FOUND_MESSAGE } from './club-voucher-orders.constants';

/** 可核对状态：只有未支付的订单才可能因为在途回调而落后于微信侧 */
const VERIFIABLE_STATUS = 'unpaid';

@Injectable()
export class ClubVoucherOrderWechatVerifyService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clubWechatVerifyService: ClubWechatVerifyService,
    private readonly clubWechatTransactionService: ClubWechatTransactionService,
    private readonly clubVoucherOrderPaymentService: ClubVoucherOrderPaymentService,
  ) {}

  /**
   * 回微信侧核对团购券订单，确认已支付则补落账。
   *
   * @returns true 表示本次确实补了落账（调用方据此决定是否需要重查）
   */
  async verifyAndSettle(userId: number, orderNo: string): Promise<boolean> {
    return this.verifyAndSettleOrder({ orderNo, userId });
  }

  /**
   * 按订单号核对并补落账（服务端补偿任务用，不绑定用户）。
   *
   * 支付回调丢失时（隧道不可达 / 微信重投耗尽），服务端据此主动查单，
   * 让商家端在用户还没返回小程序时就能收到新订单广播。
   */
  async verifyAndSettleByOrderNo(orderNo: string): Promise<boolean> {
    return this.verifyAndSettleOrder({ orderNo });
  }

  /**
   * 顾客主动取消支付后关闭原单并释放预留：
   * 仅允许操作本人订单，且仅处理未支付单；已支付/已终结的订单原样返回 released=false。
   * 先关微信侧再释放，避免「本地已释放库存、用户随后仍能付款」。
   */
  async cancelUnpaidForUser(
    userId: number,
    orderNo: string,
  ): Promise<{ orderNo: string; released: boolean; status: string }> {
    const order = await this.prisma.clubVoucherOrder.findFirst({
      where: { orderNo, userId },
      select: { orderNo: true, status: true },
    });
    if (!order) {
      throw new NotFoundException(
        clubVoucherError(
          CLUB_VOUCHER_ERROR_CODE.RESOURCE_ORDER_NOT_FOUND,
          CLUB_VOUCHER_ORDER_NOT_FOUND_MESSAGE,
        ),
      );
    }
    if (order.status !== VERIFIABLE_STATUS) {
      return {
        orderNo: order.orderNo,
        released: false,
        status: order.status,
      };
    }
    const released = await this.closeAndReleaseUnpaid(orderNo);
    // 关单可能发现已付款并补落账、或已释放变 expired：回读最新状态供前端决定结局
    const latest = await this.prisma.clubVoucherOrder.findFirst({
      where: { orderNo: order.orderNo },
      select: { status: true },
    });
    return {
      orderNo: order.orderNo,
      released,
      status: latest?.status ?? order.status,
    };
  }

  /**
   * 关闭超时未支付订单并释放建单时预留的库存。
   *
   * 释放库存前必须先让微信侧不可再支付（关单），否则会出现「本地已释放库存、
   * 用户随后付款成功」——钱收了却没券。关单返回 paid 说明用户其实已付款，
   * 这里改为补落账，绝不能释放。
   *
   * 余额支付没有微信单：unpaid 只可能是下单结算失败（钱未扣），可直接释放。
   *
   * @returns 是否真正释放了预留库存
   */
  async closeAndReleaseUnpaid(orderNo: string): Promise<boolean> {
    const order = await this.prisma.clubVoucherOrder.findFirst({
      where: { orderNo },
      select: {
        id: true,
        orderNo: true,
        storeId: true,
        customerId: true,
        productId: true,
        productName: true,
        status: true,
        paymentChannel: true,
        stockReservedQuantity: true,
        pointsUsed: true,
        pointsReservedAt: true,
      },
    });

    // 库存与积分都没预留：没有需要释放的东西（历史订单或已释放）
    if (
      !order ||
      order.status !== VERIFIABLE_STATUS ||
      (order.stockReservedQuantity <= 0 && !order.pointsReservedAt)
    ) {
      return false;
    }

    if (order.paymentChannel !== CLUB_CHANNEL_BALANCE) {
      const result = await this.clubWechatTransactionService.closeOrder({
        storeId: order.storeId,
        orderNo: order.orderNo,
      });
      if (result === 'paid') {
        // 已付款：补落账（落账会消费预留），不能释放库存
        await this.verifyAndSettleOrder({ orderNo: order.orderNo });
        return false;
      }
    }

    return releaseVoucherOrderReservation(this.prisma, order);
  }

  private async verifyAndSettleOrder(where: {
    orderNo: string;
    userId?: number;
  }): Promise<boolean> {
    const order = await this.prisma.clubVoucherOrder.findFirst({
      where,
      select: {
        storeId: true,
        orderNo: true,
        status: true,
        paidAmountFen: true,
      },
    });

    // 订单不存在或不属于当前用户：交给正式查询链路给出统一错误，这里静默跳过
    if (!order || order.status !== VERIFIABLE_STATUS) {
      return false;
    }

    const verified = await this.clubWechatVerifyService.confirmPaidOnWechat({
      scope: 'voucher',
      storeId: order.storeId,
      outTradeNo: order.orderNo,
      expectedAmountFen: order.paidAmountFen,
    });

    if (!verified) {
      return false;
    }

    await this.clubVoucherOrderPaymentService.confirmOrderPaidByCallback(
      order.orderNo,
      {
        amountFen: verified.amountFen,
        transactionId: verified.transactionId,
        paidAtMs: verified.paidAtMs,
      },
    );

    return true;
  }
}
