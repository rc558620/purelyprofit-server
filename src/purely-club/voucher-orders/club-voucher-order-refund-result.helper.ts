// 团购券退款的结果映射：回读落库结果 + 转对外结构 + 生成退款单号
//
// 从 club-voucher-order-refund.service.ts 抽出的原因：这一组全是「输入输出形状」的
// 纯映射，和资金编排无关；混在编排里既拉长文件，也让「对外字段一律以持久化值为准」
// 这条口径埋没在两百行下单流程之间。
import { BadRequestException } from '@nestjs/common';
import type { ClubVoucherOrder } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import { formatShanghaiDateTime } from '../../shared/shanghai-time.utils';
import {
  CLUB_VOUCHER_ERROR_CODE,
  clubVoucherError,
} from './club-voucher-orders.errors';
import { CLUB_VOUCHER_ORDER_NOT_FOUND_MESSAGE } from './club-voucher-orders.constants';
import type {
  ClubVoucherMerchantRejectResult,
  ClubVoucherRefundResult,
  SettledOrderSnapshot,
} from './club-voucher-order-refund.types';

/** 从数据库回读落库结果：对外字段一律以持久化值为准，不做本地推测 */
export async function reloadSettledSnapshot(
  prisma: PrismaService,
  orderId: number,
): Promise<SettledOrderSnapshot> {
  const latest = await prisma.clubVoucherOrder.findUnique({
    where: { id: orderId },
    select: {
      orderNo: true,
      voucherCode: true,
      paidAmountFen: true,
      refundAt: true,
      refundAmountFen: true,
      rejectedAt: true,
      rejectedByStaffName: true,
    },
  });
  if (!latest) {
    throw new BadRequestException(
      clubVoucherError(
        CLUB_VOUCHER_ERROR_CODE.RESOURCE_ORDER_NOT_FOUND,
        CLUB_VOUCHER_ORDER_NOT_FOUND_MESSAGE,
      ),
    );
  }
  return latest;
}

/** 已有订单行转快照（幂等分支复用，避免为一次返回再查库） */
export function toSettledSnapshot(
  order: ClubVoucherOrder,
): SettledOrderSnapshot {
  return {
    orderNo: order.orderNo,
    voucherCode: order.voucherCode,
    paidAmountFen: order.paidAmountFen,
    refundAt: order.refundAt,
    refundAmountFen: order.refundAmountFen,
    rejectedAt: order.rejectedAt,
    rejectedByStaffName: order.rejectedByStaffName,
  };
}

/** 用户端退款返回 */
export function toRefundResult(
  snapshot: SettledOrderSnapshot,
): ClubVoucherRefundResult {
  return {
    orderNo: snapshot.orderNo,
    status: 'refunded',
    refundAt: formatDateTime(snapshot.refundAt ?? new Date()),
    refundAmountFen: snapshot.refundAmountFen ?? snapshot.paidAmountFen,
  };
}

/** 商家端拒绝返回 */
export function toRejectResult(
  snapshot: SettledOrderSnapshot,
): ClubVoucherMerchantRejectResult {
  return {
    orderNo: snapshot.orderNo,
    voucherCode: snapshot.voucherCode ?? '',
    status: 'refunded',
    refundAt: formatDateTime(snapshot.refundAt ?? new Date()),
    refundAmountFen: snapshot.refundAmountFen ?? snapshot.paidAmountFen,
    // 以数据库为准：没有拒单记录（顾客自行退款）就返回 null，
    // 否则前端会把退款时间当成「商家拒单」渲染成当前员工的操作
    rejectedAt: snapshot.rejectedAt
      ? formatDateTime(snapshot.rejectedAt)
      : null,
    rejectedByStaffName: snapshot.rejectedByStaffName,
  };
}

/**
 * 生成退款单号：RF + 订单号（微信 out_refund_no，同一订单恒定不变）。
 * 必须由订单号确定性派生——随机值会让并发的两笔退款或失败重试在微信侧被当成多笔
 * 不同退款：只有一笔能落到 DB，其余要么重复出款，要么「钱已退而订单状态未变更」。
 */
export function buildRefundNo(orderNo: string): string {
  return `RF${orderNo.replace(/[^A-Za-z0-9_-]/g, '')}`;
}

/** 上海墙钟 `YYYY-MM-DD HH:mm`，与核销链路共用同一份共享工具。 */
function formatDateTime(date: Date): string {
  return formatShanghaiDateTime(date.getTime());
}
