// 中断退款收敛：把「占位已写、终态未落」的退款推进到终态
//
// 退款是「占位 → 出款 → 终态」三步，中间任何一步中断（微信返回 PROCESSING、
// 请求超时、进程重启）都会留下 `refund_no` 非空但状态仍是 pending 的订单：
// 券已被 refund_no 与开台/核销互斥（不可用），商家端却仍显示待接单，
// 且没有任何链路会再推进它。本服务是唯一的收敛入口，由定时补偿任务与
// 微信退款结果回调共同调用。
//
// 与「用户主动退款 / 商家拒绝」的区别：那两条链路以异常形式把结果回给操作人；
// 这里没有操作人，必须自己裁决，且 ABNORMAL 一律不动数据、只告警。
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import type { ClubVoucherOrder } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { isBalancePaymentChannel } from '../payments/club-payment-channels.constants';
import { ClubWechatRefundService } from '../payments/club-wechat-refund.service';
import { ScanOrderingRealtimeService } from '../scan-ordering/scan-ordering-realtime.service';
import {
  CLUB_VOUCHER_ERROR_CODE,
  clubVoucherError,
} from './club-voucher-orders.errors';
import { CLUB_VOUCHER_REFUND_PROCESSING_MESSAGE } from './club-voucher-orders.constants';
import {
  REFUNDABLE_STATUSES,
  releaseRefundSlot,
  settleRefundTerminal,
} from './club-voucher-order-refund-settlement.helper';
import {
  publishVoucherRefunded,
  publishVoucherRefundSlotReleased,
} from './club-voucher-refund-realtime.helper';

/**
 * 中断退款的收敛结果（补偿任务 / 退款通知共用）。
 *
 * - settled：渠道确认已出款，本地已落「已退款」并广播；
 * - processing：渠道仍在处理，保持占位等待下一次收敛；
 * - released：渠道确认未出款，占位已释放，券恢复可用；
 * - manual：渠道状态异常（ABNORMAL），占位保留，必须人工介入；
 * - skipped：无需处理或已被其它链路收敛。
 */
export type ClubVoucherRefundReconcileOutcome =
  | 'settled'
  | 'processing'
  | 'released'
  | 'manual'
  | 'skipped';

/** 渠道查单判定：只有 success 允许落终态，unknown 不能当未出款 */
type ChannelRefundState = 'success' | 'processing' | 'unavailable' | 'abnormal';

@Injectable()
export class ClubVoucherRefundConvergenceService {
  private readonly logger = new Logger(
    ClubVoucherRefundConvergenceService.name,
  );

  constructor(
    private readonly prisma: PrismaService,
    private readonly clubWechatRefundService: ClubWechatRefundService,
    private readonly realtimeService: ScanOrderingRealtimeService,
  ) {}

  /**
   * 收敛一笔中断退款（定时补偿任务调用）。
   *
   * 只处理 `refund_no` 非空且仍可退的订单：SUCCESS 落终态并广播，
   * PROCESSING 保持，CLOSED/NOT_FOUND 释放占位；ABNORMAL 保留占位交人工。
   */
  async reconcileInterruptedRefund(
    orderId: number,
  ): Promise<ClubVoucherRefundReconcileOutcome> {
    const order = await this.prisma.clubVoucherOrder.findUnique({
      where: { id: orderId },
    });
    if (!order?.refundNo || !this.isRefundableStatus(order.status)) {
      return 'skipped';
    }

    const refundNo = order.refundNo;
    const state = await this.resolveChannelState(order, refundNo);

    if (state === 'processing') return 'processing';
    if (state === 'abnormal') {
      this.logger.error(
        `中断退款渠道状态异常，保留占位待人工核对: orderNo=${order.orderNo}, refundNo=${refundNo}`,
      );
      return 'manual';
    }
    if (state === 'unavailable') {
      await releaseRefundSlot(this.prisma, order.id, refundNo);
      this.logger.error(
        `中断退款确认未出款，已释放占位: orderNo=${order.orderNo}, refundNo=${refundNo}`,
      );
      // 释放后必须广播：只清 refund_no 不通知，两端页面会一直停在「退款处理中」
      publishVoucherRefundSlotReleased(this.realtimeService, order.storeId, {
        orderNo: order.orderNo,
        voucherCode: order.voucherCode,
        status: this.releasableStatus(order.status),
      });
      return 'released';
    }

    return this.settleInterruptedOrder(order, refundNo);
  }

  /**
   * 按微信退款结果通知落终态（退款回调调用）。
   *
   * 幂等：已退款的订单直接返回 settled，不重复回补积分/库存/余额。
   */
  async applyRefundNotify(params: {
    refundNo: string;
    refundStatus: 'SUCCESS' | 'ABNORMAL' | 'CLOSED';
  }): Promise<ClubVoucherRefundReconcileOutcome> {
    const order = await this.prisma.clubVoucherOrder.findFirst({
      where: { refundNo: params.refundNo },
    });
    if (!order) return 'skipped';
    if (order.status === 'refunded') return 'settled';
    if (!this.isRefundableStatus(order.status)) return 'skipped';

    // 异常（ABNORMAL）不做任何自动处置：微信侧需要人工处理，
    // 这里释放占位会让券恢复可用，可能造成「钱在异常流程、券又被消费」。
    if (params.refundStatus === 'ABNORMAL') return 'manual';

    if (params.refundStatus === 'CLOSED') {
      await releaseRefundSlot(this.prisma, order.id, params.refundNo);
      this.logger.error(
        `微信退款关闭（未出款），已释放占位: orderNo=${order.orderNo}, refundNo=${params.refundNo}`,
      );
      // 与补偿任务同口径：释放占位后立即广播，避免两端页面停在「退款处理中」
      publishVoucherRefundSlotReleased(this.realtimeService, order.storeId, {
        orderNo: order.orderNo,
        voucherCode: order.voucherCode,
        status: this.releasableStatus(order.status),
      });
      return 'released';
    }

    return this.settleInterruptedOrder(order, params.refundNo);
  }

  /** 订单是否仍处于可退状态（收敛链路只处理这些行） */
  private isRefundableStatus(status: string): boolean {
    return (REFUNDABLE_STATUSES as readonly string[]).includes(status);
  }

  /**
   * 释放占位后券实际所处的状态。
   *
   * 可退状态只有 pending / used：used 是「已核销未开台」，释放后仍应显示已使用，
   * 广播成 pending 会让 C 端详情把已核销的券重新画成可核销。
   */
  private releasableStatus(status: string): 'pending' | 'used' {
    return status === 'used' ? 'used' : 'pending';
  }

  /**
   * 查渠道当前退款状态。
   *
   * 余额渠道没有外部出款：残留 `refund_no` 只可能来自历史脏数据，
   * 直接按未出款处理，由调用方释放占位。
   *
   * UNKNOWN 一律按「处理中」等待，绝不当成未出款 —— 把未确认当成没退，
   * 会释放占位让券恢复可用，而钱可能已经出去了。
   */
  private async resolveChannelState(
    order: ClubVoucherOrder,
    refundNo: string,
  ): Promise<ChannelRefundState> {
    if (isBalancePaymentChannel(order.paymentChannel)) return 'unavailable';

    const current = await this.clubWechatRefundService.queryRefund({
      storeId: order.storeId,
      orderNo: order.orderNo,
      refundNo,
    });

    if (current.status === 'SUCCESS') return 'success';
    if (current.status === 'ABNORMAL') return 'abnormal';
    if (current.status === 'PROCESSING' || current.status === 'UNKNOWN') {
      return 'processing';
    }
    return 'unavailable';
  }

  /**
   * 把已确认出款的订单落终态并广播。
   *
   * 落库带 `refund_no + 可退状态` 前置条件（见 settleRefundTerminal），
   * 并发下被用户退款 / 商家拒绝 / 另一次补偿抢先时 `count = 0`，
   * 这里视为「已被其它链路收敛」而不是故障。
   */
  private async settleInterruptedOrder(
    order: ClubVoucherOrder,
    refundNo: string,
  ): Promise<ClubVoucherRefundReconcileOutcome> {
    try {
      await settleRefundTerminal(this.prisma, order, {
        orderId: order.id,
        orderNo: order.orderNo,
        paidAmountFen: order.paidAmountFen,
        channel: isBalancePaymentChannel(order.paymentChannel)
          ? 'balance'
          : 'wechat',
        refundNo,
        slotClaimed: true,
        conflict: clubVoucherError(
          CLUB_VOUCHER_ERROR_CODE.STATUS_ORDER_PROCESSING,
          CLUB_VOUCHER_REFUND_PROCESSING_MESSAGE,
        ),
      });
    } catch (error) {
      if (!(error instanceof BadRequestException)) throw error;
      this.logger.warn(
        `中断退款落库被并发抢占，已放弃本次收敛: orderNo=${order.orderNo}, refundNo=${refundNo}`,
      );
      return 'skipped';
    }

    this.logger.log(
      `中断退款补齐成功: orderNo=${order.orderNo}, refundNo=${refundNo}`,
    );
    const latest = await this.prisma.clubVoucherOrder.findUnique({
      where: { id: order.id },
      select: { orderNo: true, voucherCode: true, refundAt: true },
    });
    if (latest) {
      publishVoucherRefunded(this.realtimeService, order.storeId, latest);
    }
    return 'settled';
  }
}
