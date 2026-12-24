// 团购券退款的「占位 / 终态 / 回补」事务辅助：与退款资格裁决、外部渠道调用分离
//
// 退款必须先占位再出款：占位前出款会出现「钱已退、券仍可开台」；
// 占位即把 refund_no 写入订单行（唯一索引 + 条件更新），
// 开台与核销的原子更新都要求 refund_no IS NULL，从而在数据库层互斥。
import { BadRequestException, Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService, TX_TIMEOUT_MEDIUM } from '../../prisma/prisma.service';
import { isBalancePaymentChannel } from '../payments/club-payment-channels.constants';
import {
  restorePointsAndStock,
  restoreVoucherBalance,
} from './club-voucher-order-refund-restore.helper';
import type { RefundRestoreOrder } from './club-voucher-order-refund-restore.helper';
import type { ClubVoucherErrorPayload } from './club-voucher-orders.errors';

const logger = new Logger('ClubVoucherOrderRefundSettlement');

/** 可退款状态：pending（待使用）与 used-未开台 */
export const REFUNDABLE_STATUSES = ['pending', 'used'] as const;

/** 测试模式（手动确认支付）落账交易号前缀：微信侧不存在真实交易 */
const DEV_PAYMENT_TRANSACTION_PREFIX = 'dev-';

/**
 * 是否为无外部渠道出款的本地退款单：
 * - 余额渠道：本地账户回补，不调微信；
 * - 实付 0 元订单：从未向微信下单，不能发 0 分退款请求；
 * - 测试模式手动确认支付订单（transactionId = dev-xxx）：微信侧没有真实交易，
 *   若按微信渠道发起退款会被微信回 RESOURCE_NOT_EXISTS（订单不存在），
 *   导致退款占位永远无法收敛。
 */
export function isLocalRefundOrder(order: {
  paymentChannel: string;
  paidAmountFen: number;
  transactionId?: string | null;
}): boolean {
  return (
    isBalancePaymentChannel(order.paymentChannel) ||
    order.paidAmountFen <= 0 ||
    order.transactionId?.startsWith(DEV_PAYMENT_TRANSACTION_PREFIX) === true
  );
}

/** 本地退款单的退款渠道：余额记 balance，零元 / 测试单保留原微信支付方式口径 */
export function resolveLocalRefundChannel(order: {
  paymentChannel: string;
}): 'balance' | 'wechat' {
  return isBalancePaymentChannel(order.paymentChannel) ? 'balance' : 'wechat';
}

/**
 * 退款渠道明确 CLOSED 后是否可以释放占位。
 *
 * 券仍在有效期内时可安全释放（券恢复可用）；但过期券（尤其过期撤销退款任务）
 * 释放后只会停在已过期且款未退，必须保留占位等待人工或后续核对。
 */
export function canReleaseRefundSlotAfterChannelClosed(
  order: {
    expiresAt?: Date | null;
  },
  now: Date = new Date(),
): boolean {
  return order.expiresAt == null || order.expiresAt.getTime() > now.getTime();
}

/** 拒绝经办人快照 */
export interface RefundOperator {
  name: string | null;
  role: 'owner' | 'manager' | 'staff' | null;
}

/** 落终态所需参数 */
export interface TerminalRefundParams {
  orderId: number;
  orderNo: string;
  paidAmountFen: number;
  channel: 'wechat' | 'balance';
  refundNo: string;
  /** 商家拒绝时写入的经办人；用户主动退款为空 */
  rejectBy?: RefundOperator;
  /** 占位是否已在本函数之外写入（中断恢复场景） */
  slotClaimed: boolean;
  /** 并发抢占失败时抛给前端的业务异常载荷 */
  conflict: ClubVoucherErrorPayload;
}

/** 退款行更新条件：必须仍是可退状态、未绑定会话 */
function buildRefundWhere(
  orderId: number,
  refundNo: string,
  slotClaimed: boolean,
): Prisma.ClubVoucherOrderWhereInput {
  return {
    id: orderId,
    status: { in: [...REFUNDABLE_STATUSES] },
    usedSessionId: null,
    // 已绑定餐饮扫码点餐单的券不可退款：与扫码核销绑定在数据库写条件层互斥
    usedScanOrderId: null,
    // 未占位时必须仍是「无退款单」；已占位时必须仍是本次退款单，避免并发覆盖
    refundNo: slotClaimed ? refundNo : null,
  };
}

/** 退款终态写入字段（两条渠道共用，只有渠道字段不同） */
function buildRefundedData(
  paidAmountFen: number,
  channel: 'wechat' | 'balance',
  refundNo: string,
  rejectBy?: RefundOperator,
): Prisma.ClubVoucherOrderUpdateManyMutationInput {
  return {
    status: 'refunded',
    refundAt: new Date(),
    refundAmountFen: paidAmountFen,
    refundChannel: channel,
    refundNo,
    ...(rejectBy
      ? {
          rejectedAt: new Date(),
          rejectedByStaffName: rejectBy.name,
          rejectedByStaffRole: rejectBy.role,
        }
      : {}),
  };
}

/**
 * 原子占位：把 refund_no 写到订单行，作为「退款进行中」标记。
 *
 * 商家拒单场景必须**同时**写入拒绝时间与经办人：退款常走「占位 → 微信返回
 * PROCESSING → 回调/补偿落终态」的异步链路，若归因只写在终态那一步，异步落地
 * 时经办人上下文早已丢失，商家端会把这笔退款错误归因成「用户已退款」。
 *
 * @returns 是否抢到占位；false 表示已被并发退款或开台抢占
 */
export async function claimRefundSlot(
  prisma: PrismaService,
  orderId: number,
  refundNo: string,
  rejectBy?: RefundOperator,
): Promise<boolean> {
  const claimed = await prisma.clubVoucherOrder.updateMany({
    where: buildRefundWhere(orderId, refundNo, false),
    data: {
      refundNo,
      ...(rejectBy
        ? {
            rejectedAt: new Date(),
            rejectedByStaffName: rejectBy.name,
            rejectedByStaffRole: rejectBy.role,
          }
        : {}),
    },
  });
  return claimed.count === 1;
}

/**
 * 释放占位：仅在确认渠道退款未成功时调用。
 *
 * 占位阶段可能已写入商家拒单归因；退款未成立时拒单同样不成立，
 * 必须一并清除，否则订单仍是待使用却带「商家已拒绝」快照。
 */
export async function releaseRefundSlot(
  prisma: PrismaService,
  orderId: number,
  refundNo: string,
  clearRejectInfo = true,
): Promise<void> {
  await prisma.clubVoucherOrder.updateMany({
    where: {
      id: orderId,
      refundNo,
      status: { in: [...REFUNDABLE_STATUSES] },
    },
    data: {
      refundNo: null,
      ...(clearRejectInfo
        ? {
            rejectedAt: null,
            rejectedByStaffName: null,
            rejectedByStaffRole: null,
          }
        : {}),
    },
  });
}

/**
 * 落退款终态：状态回写 + 积分/库存回补（余额渠道再回补储值余额），同一事务。
 *
 * 回补失败会整体回滚：微信渠道留下 refund_no 占位（下次凭查单补齐），
 * 余额渠道不留任何痕迹，绝不会出现「已退款但余额没退」。
 */
export async function settleRefundTerminal(
  prisma: PrismaService,
  order: RefundRestoreOrder & { id: number },
  params: TerminalRefundParams,
): Promise<void> {
  await prisma.$transaction(
    async (tx) => {
      const updated = await tx.clubVoucherOrder.updateMany({
        where: buildRefundWhere(
          params.orderId,
          params.refundNo,
          params.slotClaimed,
        ),
        data: buildRefundedData(
          params.paidAmountFen,
          params.channel,
          params.refundNo,
          params.rejectBy,
        ),
      });
      if (updated.count !== 1) {
        // 渠道已出款但本地未落账：必须留痕，按退款单号到商户平台人工核对
        if (params.channel === 'wechat') {
          logger.error(
            `团购券退款落库失败，微信侧已出款，请人工核对: orderNo=${params.orderNo}, refundNo=${params.refundNo}`,
          );
        }
        throw new BadRequestException(params.conflict);
      }

      await restorePointsAndStock(tx, order);
      await restoreVoucherBalance(tx, order, params.channel);
    },
    { timeout: TX_TIMEOUT_MEDIUM },
  );
}
