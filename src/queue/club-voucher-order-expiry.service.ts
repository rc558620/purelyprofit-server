import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { buildOverdueVoucherOrderWhere } from '../purely-club/voucher-orders/club-voucher-order-expiry.helper';

/** 单批翻转行数：控制单条 UPDATE 的行锁范围与执行时长 */
const EXPIRY_BATCH_SIZE = 500;

/** 单次任务最多处理的批次数：兜底防止异常数据导致单次任务长期占用 worker */
const EXPIRY_MAX_BATCHES = 20;

/**
 * 团购券订单过期翻转服务。
 *
 * 背景：过期翻转原先挂在 C 端列表 / 详情读接口里（懒过期写），
 * 读接口夹带写操作会在高并发读时放大写压力、并让只读请求也持有写事务。
 * 现改为独立定时任务承担，读接口只在返回态派生 expired。
 *
 * 语义不变性：过期券不可用的判定在核销（`club-voucher-order-verify.service.ts`）
 * 与退款（`club-voucher-order-refund.service.ts`）两条写入链路上各自按 `expiresAt`
 * 独立拦截，不依赖这里的翻转结果，所以翻转时机只影响展示而不会放宽可用性。
 *
 * 未支付订单（unpaid）的库存预留不在这里释放：释放前必须先关闭微信支付单，
 * 否则会出现「库存已回补、用户随后付款成功」。该动作由支付对账任务
 * （`club-voucher-payment-reconcile.service.ts`）在确认不可支付后完成。
 *
 * 并发安全：
 * - BullMQ repeatable job 在 Redis 侧唯一，多 worker 只有一个实例执行；
 * - 翻转条件带前置状态与未履约条件，即使被并发执行，
 *   同一行也只有一次能命中，`count` 不会重复累计（影响行数即真实翻转数）。
 * - 顾客端已确认但店员未履约的 used 券同样按有效期翻转，已履约（usedAt/绑定字段非空）
 *   的 used 券不会被误翻转。
 */
@Injectable()
export class ClubVoucherOrderExpiryService {
  private readonly logger = new Logger(ClubVoucherOrderExpiryService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * 批量把「已过有效期且仍待履约」的订单翻转为 expired：
   * - pending 到期；
   * - used 但仅顾客确认（verifyAt 非空）、店员尚未履约（未绑定会话/扫码单）到期。
   *
   * @returns 本次实际翻转的订单数（以 UPDATE 影响行数为准）
   */
  async expireOverdueOrders(): Promise<number> {
    const startedAt = Date.now();
    const now = new Date();
    let expired = 0;

    for (let batch = 0; batch < EXPIRY_MAX_BATCHES; batch += 1) {
      const rows = await this.prisma.clubVoucherOrder.findMany({
        // refund_no 非空 = 退款占位中：钱可能已出款，翻转成 expired 会让
        // 退款落账（只接受 pending/used）永远失败，库存与积分也回补不了
        where: buildOverdueVoucherOrderWhere(now),
        orderBy: { id: 'asc' },
        take: EXPIRY_BATCH_SIZE,
        select: { id: true },
      });
      if (rows.length === 0) {
        break;
      }

      const result = await this.prisma.clubVoucherOrder.updateMany({
        // 前置状态 + 有效期 + 未履约条件：并发下被别的实例抢先翻转的行不会重复计数。
        // refund_no: null 与查询条件一致，避免「查询后刚被写入退款占位」的行被误翻。
        where: {
          id: { in: rows.map((row) => row.id) },
          ...buildOverdueVoucherOrderWhere(now),
        },
        data: { status: 'expired' },
      });
      expired += result.count;

      if (rows.length < EXPIRY_BATCH_SIZE) {
        break;
      }
    }

    this.logger.log(
      `[club-voucher-order-expiry] expired=${expired} durationMs=${Date.now() - startedAt}`,
    );
    return expired;
  }
}
