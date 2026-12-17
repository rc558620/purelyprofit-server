// 扫码点餐核销单撤销纯逻辑：绑定快照、过期判定、原子解绑/退款占位、撤销审计与关闭原因
import type { Prisma } from '@prisma/client';
import { ConflictException } from '@nestjs/common';
import { buildRefundNo } from '../../../purely-club/voucher-orders/club-voucher-order-refund-result.helper';
import type { VoucherOrderOperatorSnapshot } from '../voucher-orders/voucher-order-operator.helper';

/** 撤销触发原因（写入 ClubVoucherOrderRevocation.reason 与 dedupeKey 前缀） */
export const VOUCHER_REVOCATION_REASON = {
  SCAN_ORDER_REJECTED: 'scan_order_rejected',
  SCAN_ORDER_TIMEOUT: 'scan_order_timeout',
} as const;

export type VoucherRevocationReason =
  (typeof VOUCHER_REVOCATION_REASON)[keyof typeof VOUCHER_REVOCATION_REASON];

/** 当前绑定的餐饮纯利宝团购券最小快照 */
export interface BoundVoucherSnapshot {
  id: number;
  orderNo: string;
  voucherCode: string | null;
  paymentChannel: string;
  expiresAt: Date | null;
  packageVersion: number | null;
  packageName: string | null;
}

/** 撤销事务提交后的后续动作：退券恢复待使用 / 已过期转原路退款 */
export type VoucherRevocationOutcome =
  | {
      action: 'restored';
      storeId: number;
      voucherOrderId: number;
      voucherOrderNo: string;
      voucherCode: string;
    }
  | {
      action: 'refund';
      storeId: number;
      voucherOrderId: number;
      voucherOrderNo: string;
      voucherCode: string;
      refundNo: string;
    };

/** 撤销事务入参 */
export interface RevokeVoucherInTransactionInput {
  storeId: number;
  scanOrderId: number;
  scanOrderNo: string;
  voucher: BoundVoucherSnapshot;
  reasonType: VoucherRevocationReason;
  operatorType: 'merchant' | 'system';
  operator: VoucherOrderOperatorSnapshot | null;
  /** 原始业务关闭原因（用于审计快照） */
  baseReason: string;
  /** 撤销时刻（测试可注入） */
  now?: Date;
}

/** 判定券在给定时刻是否已过有效期 */
export const isVoucherExpiredAt = (
  expiresAt: Date | null,
  now: Date,
): boolean => expiresAt !== null && expiresAt.getTime() <= now.getTime();

/** 撤销建单关闭原因：区分「退券待使用」与「过期原路退款」，不沿用普通手工单线下退款文案 */
export const buildVoucherRevocationCloseReason = (
  baseReason: string,
  expiredAtRevocation: boolean,
): string =>
  expiredAtRevocation
    ? `${baseReason}（纯利宝团购券核销已撤销，原券已过期，按原支付渠道退款）`
    : `${baseReason}（纯利宝团购券核销已撤销，原券已退回待使用）`;

/** 撤销审计快照：只放可追溯标识与时间，不放手机号/完整券码 */
export const buildVoucherRevocationAuditSnapshot = (
  input: RevokeVoucherInTransactionInput,
  expiredAtRevocation: boolean,
  refundNo: string | null,
): Prisma.InputJsonValue =>
  ({
    scanOrderId: input.scanOrderId,
    scanOrderNo: input.scanOrderNo || null,
    baseReason: input.baseReason,
    expiredAtRevocation,
    refundStrategy: expiredAtRevocation ? 'refund' : 'restore',
    expiresAt: input.voucher.expiresAt?.toISOString() ?? null,
    packageVersion: input.voucher.packageVersion,
    packageName: input.voucher.packageName,
    refundNo,
  }) as Prisma.InputJsonValue;

/**
 * 事务内核销撤销：按当前绑定 ID 原子解绑券并恢复待使用；若撤销时已过期则同时占位退款单号，
 * 由事务提交后按原支付渠道发起退款。旧关闭事件因绑定 ID 与状态条件不会影响再次核销的新单。
 */
export const revokeBoundVoucherInTransaction = async (
  tx: Pick<
    Prisma.TransactionClient,
    'clubVoucherOrder' | 'clubVoucherOrderRevocation'
  >,
  input: RevokeVoucherInTransactionInput,
): Promise<VoucherRevocationOutcome> => {
  const now = input.now ?? new Date();
  const expired = isVoucherExpiredAt(input.voucher.expiresAt, now);
  const refundNo = expired ? buildRefundNo(input.voucher.orderNo) : null;
  const updated = await tx.clubVoucherOrder.updateMany({
    where: {
      id: input.voucher.id,
      storeId: input.storeId,
      platform: 'chunlibao',
      usage: 'scan_ordering',
      status: 'used',
      usedScanOrderId: input.scanOrderId,
      usedSessionId: null,
      refundNo: null,
    },
    data: {
      status: 'pending',
      usedScanOrderId: null,
      usedAt: null,
      // 用户端自助核销时间一并清空：撤销退回待使用后不应残留旧的核销时间
      verifyAt: null,
      usedStoreId: null,
      usedByStaffId: null,
      usedByStaffName: null,
      usedByStaffRole: null,
      ...(refundNo ? { refundNo } : {}),
    },
  });
  if (updated.count !== 1) {
    throw new ConflictException('团购券核销状态已变化，请刷新后重试');
  }
  await tx.clubVoucherOrderRevocation.create({
    data: {
      storeId: input.storeId,
      voucherOrderId: input.voucher.id,
      voucherOrderNoSnapshot: input.voucher.orderNo,
      scanOrderId: input.scanOrderId,
      scanOrderNoSnapshot: input.scanOrderNo || null,
      reason: input.reasonType,
      dedupeKey: `${input.reasonType}:${input.scanOrderId}`,
      previousStatus: 'used',
      nextStatus: 'pending',
      voucherRestored: !expired,
      refundNo,
      operatorType: input.operatorType,
      operatorStaffId: input.operator?.staffId ?? null,
      operatorName: input.operator?.name ?? null,
      operatorRole: input.operator?.role ?? null,
      snapshot: buildVoucherRevocationAuditSnapshot(input, expired, refundNo),
    },
  });
  const voucherCode = input.voucher.voucherCode ?? '';
  return expired && refundNo
    ? {
        action: 'refund',
        storeId: input.storeId,
        voucherOrderId: input.voucher.id,
        voucherOrderNo: input.voucher.orderNo,
        voucherCode,
        refundNo,
      }
    : {
        action: 'restored',
        storeId: input.storeId,
        voucherOrderId: input.voucher.id,
        voucherOrderNo: input.voucher.orderNo,
        voucherCode,
      };
};
