// 团购券订单退款服务：pending / used-未开台 可退；按支付渠道原路退回（微信/储值余额）+ 积分退回 + 库存回补（幂等）
//
// 职责边界：本文件只做「取单 → 交给编排 → 回读结果」；
//   可退裁决：club-voucher-order-refund-eligibility.helper.ts
//   退款编排（占位 → 出款 → 终态）：club-voucher-order-refund-orchestrator.helper.ts
//   事务落库：club-voucher-order-refund-settlement.helper.ts
//   账目回补（积分 / 库存 / 余额 / 等级）：club-voucher-order-refund-restore.helper.ts
import { BadRequestException, Injectable } from '@nestjs/common';
import type { ClubVoucherOrder, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { ClubWechatRefundService } from '../payments/club-wechat-refund.service';
import { isBalancePaymentChannel } from '../payments/club-payment-channels.constants';
import { ScanOrderingRealtimeService } from '../scan-ordering/scan-ordering-realtime.service';
import type { ClubCurrentContext } from '../stores/club-stores.types';
import {
  CLUB_VOUCHER_ERROR_CODE,
  clubVoucherError,
} from './club-voucher-orders.errors';
import {
  CLUB_VOUCHER_ORDER_NOT_FOUND_MESSAGE,
  CLUB_VOUCHER_REFUND_NOT_ALLOWED_MESSAGE,
  CLUB_VOUCHER_REFUND_PROCESSING_MESSAGE,
  CLUB_VOUCHER_REFUND_USED_SESSION_MESSAGE,
} from './club-voucher-orders.constants';
import { publishVoucherRefunded } from './club-voucher-refund-realtime.helper';
import { runRefundSettlement } from './club-voucher-order-refund-orchestrator.helper';
import { settleRefundTerminal } from './club-voucher-order-refund-settlement.helper';
import {
  reloadSettledSnapshot,
  toRejectResult,
  toRefundResult,
  toSettledSnapshot,
} from './club-voucher-order-refund-result.helper';
import { startWechatRefundWithClaimedSlot } from './club-voucher-order-wechat-refund.helper';
import type {
  ClubVoucherMerchantRejectResult,
  ClubVoucherRefundResult,
  RefundOrchestrationDeps,
  RefundRun,
} from './club-voucher-order-refund.types';

@Injectable()
export class ClubVoucherOrderRefundService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clubWechatRefundService: ClubWechatRefundService,
    private readonly realtimeService: ScanOrderingRealtimeService,
  ) {}

  /** 用户端退款：pending / used-未开台 可退；used-已开台 禁止；幂等（已退款直接返回） */
  async refundVoucherOrder(
    currentContext: ClubCurrentContext,
    orderNo: string,
  ): Promise<ClubVoucherRefundResult> {
    const order = await this.findOrderOrThrow({
      orderNo,
      userId: currentContext.user.id,
    });

    // 幂等：已退款直接返回数据库中的退款结果
    if (order.status === 'refunded') {
      return toRefundResult(toSettledSnapshot(order));
    }

    await runRefundSettlement(this.orchestrationDeps(), order, {
      reason: '用户主动退款',
      logLabel: '团购券退款成功',
      conflict: clubVoucherError(
        CLUB_VOUCHER_ERROR_CODE.STATUS_REFUND_USED_SESSION,
        CLUB_VOUCHER_REFUND_USED_SESSION_MESSAGE,
      ),
    });

    const latest = await reloadSettledSnapshot(this.prisma, order.id);
    // 事务提交成功后才广播退款事件：store 房间（商家端订单页实时刷新）+ voucher-order 房间与 native 订阅者（purelyClub 详情页）
    publishVoucherRefunded(this.realtimeService, order.storeId, latest);
    return toRefundResult(latest);
  }

  /**
   * 商家端拒绝接单：pending（无论是否已确认）与 used-未开台（已核销未绑定开台会话）可拒；
   * 微信原路退回 + 积分返还 + 库存回补 + 记录拒绝信息（幂等：已退款直接返回）。
   */
  async rejectVoucherOrderByMerchant(params: {
    storeId: number;
    orderNo: string;
    rejectedByStaffName: string | null;
    rejectedByStaffRole: 'owner' | 'manager' | 'staff' | null;
  }): Promise<ClubVoucherMerchantRejectResult> {
    const order = await this.findOrderOrThrow({
      orderNo: params.orderNo,
      storeId: params.storeId,
    });

    // 幂等：已退款直接返回数据库中的拒单/退款信息，不再用当前操作人补归因
    if (order.status === 'refunded') {
      return toRejectResult(toSettledSnapshot(order));
    }

    await runRefundSettlement(this.orchestrationDeps(), order, {
      reason: '商家拒绝接单',
      logLabel: '商家拒绝团购券订单成功',
      conflict: clubVoucherError(
        CLUB_VOUCHER_ERROR_CODE.STATUS_REFUND_NOT_ALLOWED,
        CLUB_VOUCHER_REFUND_NOT_ALLOWED_MESSAGE,
      ),
      rejectBy: {
        name: params.rejectedByStaffName,
        role: params.rejectedByStaffRole,
      },
      // 用户端核销后不再提供退款入口，允许商家在团购订单页继续拒绝退款
      allowUserVerifiedUsed: true,
    });

    return toRejectResult(await reloadSettledSnapshot(this.prisma, order.id));
  }

  /**
   * 核销撤销且原券已过期时的原路退款续跑：
   * 关单事务已原子解绑并写入 refundNo 占位（状态回 pending），此处按原支付渠道
   * （余额当场落终态 / 微信发起并分派结果）继续，绝不重新占位或重复发起。
   * 失败时保留占位交由中断退款补偿任务收敛。
   */
  async continueRevokedExpiredRefund(params: {
    orderId: number;
    refundNo: string;
    reason: string;
    logLabel: string;
  }): Promise<void> {
    const order = await this.prisma.clubVoucherOrder.findUnique({
      where: { id: params.orderId },
    });
    if (
      !order ||
      order.refundNo !== params.refundNo ||
      (order.status !== 'pending' && order.status !== 'used')
    ) {
      return;
    }

    const conflict = clubVoucherError(
      CLUB_VOUCHER_ERROR_CODE.STATUS_ORDER_PROCESSING,
      CLUB_VOUCHER_REFUND_PROCESSING_MESSAGE,
    );

    // 余额渠道或实付 0 元订单无需调用微信退款，直接本地落终态回补积分/库存
    if (
      isBalancePaymentChannel(order.paymentChannel) ||
      order.paidAmountFen <= 0
    ) {
      const channel = isBalancePaymentChannel(order.paymentChannel)
        ? 'balance'
        : 'wechat';
      await settleRefundTerminal(this.prisma, order, {
        orderId: order.id,
        orderNo: order.orderNo,
        paidAmountFen: order.paidAmountFen,
        channel,
        refundNo: params.refundNo,
        slotClaimed: true,
        conflict,
      });
      const latest = await reloadSettledSnapshot(this.prisma, order.id);
      publishVoucherRefunded(this.realtimeService, order.storeId, latest);
      return;
    }

    const run: RefundRun = {
      order,
      refundNo: params.refundNo,
      options: {
        reason: params.reason,
        logLabel: params.logLabel,
        conflict,
      },
    };
    await startWechatRefundWithClaimedSlot(this.orchestrationDeps(), run);
    const latest = await reloadSettledSnapshot(this.prisma, order.id);
    publishVoucherRefunded(this.realtimeService, order.storeId, latest);
  }

  /** 取单：找不到统一抛「订单不存在」，避免把「不属于自己」与「状态不允许」混报 */
  private async findOrderOrThrow(
    where: Prisma.ClubVoucherOrderWhereInput,
  ): Promise<ClubVoucherOrder> {
    const order = await this.prisma.clubVoucherOrder.findFirst({ where });
    if (!order) {
      throw new BadRequestException(
        clubVoucherError(
          CLUB_VOUCHER_ERROR_CODE.RESOURCE_ORDER_NOT_FOUND,
          CLUB_VOUCHER_ORDER_NOT_FOUND_MESSAGE,
        ),
      );
    }
    return order;
  }

  /** 编排依赖：与构造函数注入的是同一组实例，便于统一替换实现 */
  private orchestrationDeps(): RefundOrchestrationDeps {
    return {
      prisma: this.prisma,
      wechatRefundService: this.clubWechatRefundService,
      realtimeService: this.realtimeService,
    };
  }
}
