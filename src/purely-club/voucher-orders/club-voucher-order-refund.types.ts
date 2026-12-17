// 团购券退款的对外返回结构与编排参数：只放类型定义
//
// 从 club-voucher-order-refund.service.ts 抽出的原因：类型与实现同文件会让
// service 与 orchestrator / mapper 互相 import，形成循环依赖；
// 收敛到独立 types 文件后，三条链路共用同一份结构口径。
import type { ClubVoucherOrder } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import type { ClubWechatRefundService } from '../payments/club-wechat-refund.service';
import type { ScanOrderingRealtimeService } from '../scan-ordering/scan-ordering-realtime.service';
import type { RefundOperator } from './club-voucher-order-refund-settlement.helper';
import type { ClubVoucherErrorPayload } from './club-voucher-orders.errors';

/** 退款结果 */
export interface ClubVoucherRefundResult {
  orderNo: string;
  status: 'refunded';
  refundAt: string;
  refundAmountFen: number;
}

/** 商家端拒绝结果（与退款同链路，额外携带拒绝时间与券码） */
export interface ClubVoucherMerchantRejectResult {
  orderNo: string;
  /** 团购券码（广播 status_changed 事件使用） */
  voucherCode: string;
  status: 'refunded';
  refundAt: string;
  refundAmountFen: number;
  /** 以数据库为准的拒绝时间；顾客自行退款（无拒单记录）时为 null */
  rejectedAt: string | null;
  /** 以数据库为准的拒单经办人；顾客自行退款时为 null，不伪造成当前操作人 */
  rejectedByStaffName: string | null;
}

/** 落库结果快照：所有对外字段一律从数据库回读，不做本地拼装 */
export interface SettledOrderSnapshot {
  orderNo: string;
  voucherCode: string | null;
  paidAmountFen: number;
  refundAt: Date | null;
  refundAmountFen: number | null;
  rejectedAt: Date | null;
  rejectedByStaffName: string | null;
}

/** 退款编排共用参数：只有文案与拒绝信息在两条链路之间不同 */
export interface RefundSettlementOptions {
  /** 微信退款单备注 */
  reason: string;
  /** 成功日志前缀 */
  logLabel: string;
  /** 并发抢占失败时抛给前端的业务异常载荷（文案 + 稳定业务码） */
  conflict: ClubVoucherErrorPayload;
  /** 商家拒绝接单时写入的经办人信息 */
  rejectBy?: RefundOperator;
  /** 是否允许「用户已核销未绑定消费凭证」的 used 券退款（仅商家端拒绝允许；用户端仅 pending 可退） */
  allowUserVerifiedUsed?: boolean;
}

/**
 * 一次退款的不可变上下文：订单 + 退款单号 + 两条链路之间差异化的文案与归因。
 *
 * 编排各步骤都只认这一个对象，避免「订单 / 单号 / 选项」三件套在十几个私有方法间反复透传。
 */
export interface RefundRun {
  order: ClubVoucherOrder;
  refundNo: string;
  options: RefundSettlementOptions;
}

/**
 * 退款编排所需依赖。
 *
 * 与 ClubVoucherOrderRefundService 注入的是同一组实例：编排本身无状态，
 * 依赖显式传入，便于单测替换与「入口只做装配」的分层约束。
 */
export interface RefundOrchestrationDeps {
  prisma: PrismaService;
  wechatRefundService: ClubWechatRefundService;
  realtimeService: ScanOrderingRealtimeService;
}
