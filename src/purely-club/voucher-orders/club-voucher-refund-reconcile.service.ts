// 团购券中断退款补偿：扫描「占位已写、终态未落」的订单，查单后收敛并可告警
//
// 背景：退款是「占位 → 出款 → 终态」三步，中间任何一步中断（微信返回 PROCESSING、
// 请求超时、进程重启）都会把订单留在 `refund_no` 非空但状态仍是 pending 的中间态。
// 此时券已被 refund_no 与开台/核销互斥（不可用），但商家端列表仍显示待接单，
// 且没有任何链路会再推进它 —— 只能靠本任务主动查单自愈。
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../prisma/prisma.service';
import { AlertService } from '../../shared/alert/alert.service';
import { ClubVoucherRefundConvergenceService } from './club-voucher-refund-convergence.service';
import type { ClubVoucherRefundReconcileOutcome } from './club-voucher-refund-convergence.service';
import { REFUNDABLE_STATUSES } from './club-voucher-order-refund-settlement.helper';

/** 单轮最多收敛的订单数（默认值，可由配置覆盖） */
const DEFAULT_BATCH_SIZE = 50;

/** 占位写入后至少等待多久才纳入收敛（默认 60s），避免与在途退款请求抢同一笔 */
const DEFAULT_MIN_AGE_SECONDS = 60;

/** 本轮补偿结果统计 */
export interface ClubVoucherRefundReconcileSummary {
  /** 扫描到的中断退款订单数 */
  scanned: number;
  /** 已落终态并广播 */
  settled: number;
  /** 渠道仍在处理，保持占位 */
  processing: number;
  /** 确认未出款，占位已释放 */
  released: number;
  /** 渠道异常，保留占位待人工核对 */
  manual: number;
  /** 无需处理 / 被其它链路收敛 */
  skipped: number;
  /** 查单或落库失败（下一轮重试） */
  failed: number;
}

/**
 * 团购券中断退款补偿服务。
 *
 * 幂等与并发：
 * - 只挑 `refund_no` 非空且仍可退的行，收敛动作本身在退款服务里是
 *   「条件更新 + 影响行数判定」，多实例同时跑也只有一笔能落库；
 * - `updatedAt` 冷却窗口保证不会与用户正在发起的退款请求抢同一笔。
 *
 * 批次轮转：原实现按 `updatedAt` 升序取最早一批，而 processing / ABNORMAL /
 * 查单失败都不会改动订单状态，`updatedAt` 不变 —— 同一批异常单每轮都被重新选中，
 * batchSize 被长期占满，后面的订单永远轮不到。现在每轮尝试后回写
 * `refundReconcileAttemptedAt`，并按它升序（NULL 优先）取批次，实现严格轮转。
 */
@Injectable()
export class ClubVoucherRefundReconcileService {
  private readonly logger = new Logger(ClubVoucherRefundReconcileService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    private readonly refundService: ClubVoucherRefundConvergenceService,
    private readonly alertService: AlertService,
  ) {}

  /** 执行一轮补偿：扫描 → 逐笔收敛 → 汇总并告警 */
  async reconcile(): Promise<ClubVoucherRefundReconcileSummary> {
    const startedAt = Date.now();
    const batchSize =
      this.configService.get<number>(
        'app.clubVoucherRefundReconcileBatchSize',
      ) ?? DEFAULT_BATCH_SIZE;
    const minAgeSeconds =
      this.configService.get<number>(
        'app.clubVoucherRefundReconcileMinAgeSeconds',
      ) ?? DEFAULT_MIN_AGE_SECONDS;

    const rows = await this.findStuckOrders(batchSize, minAgeSeconds);
    const summary: ClubVoucherRefundReconcileSummary = {
      scanned: rows.length,
      settled: 0,
      processing: 0,
      released: 0,
      manual: 0,
      skipped: 0,
      failed: 0,
    };

    // 逐笔串行：单轮量级很小（正常为 0），串行能避免同一商户退款接口被并发打满
    for (const row of rows) {
      const outcome = await this.reconcileOne(row.id, row.orderNo);
      this.count(summary, outcome);
      // 无论结果如何都要记一次尝试：否则 processing / ABNORMAL / 查单失败的单
      // 永远停在队首，把本轮名额一直占着
      const attempts = await this.markAttempted(row.id, row.orderNo);
      await this.alertIfNeeded(outcome, row.orderNo, attempts);
    }

    if (summary.scanned > 0) {
      this.logger.log(
        `[club-voucher-refund-reconcile] scanned=${summary.scanned} ` +
          `settled=${summary.settled} processing=${summary.processing} ` +
          `released=${summary.released} manual=${summary.manual} ` +
          `skipped=${summary.skipped} failed=${summary.failed} ` +
          `durationMs=${Date.now() - startedAt}`,
      );
    }
    return summary;
  }

  /** 查本轮待收敛订单：refund_no 非空、仍可退、且已过冷却窗口 */
  private findStuckOrders(
    batchSize: number,
    minAgeSeconds: number,
  ): Promise<Array<{ id: number; orderNo: string }>> {
    const cutoff = new Date(Date.now() - minAgeSeconds * 1000);
    return this.prisma.clubVoucherOrder.findMany({
      where: {
        refundNo: { not: null },
        status: { in: [...REFUNDABLE_STATUSES] },
        updatedAt: { lt: cutoff },
      },
      // 按「最近一次尝试」升序轮转：从未尝试过的（NULL）优先，
      // 试过的排到队尾，异常单不会再长期占满批次。
      // 这里不建索引：可扫描集只有「退款占位未落终态」的极少量行（正常为 0），
      // 排序成本可忽略；等量级真的上来再补 NULLS FIRST 的部分索引。
      orderBy: [
        { refundReconcileAttemptedAt: { sort: 'asc', nulls: 'first' } },
        { updatedAt: 'asc' },
      ],
      take: Math.max(1, batchSize),
      select: { id: true, orderNo: true },
    });
  }

  /**
   * 回写本轮尝试，供下一轮轮转。
   *
   * 必须覆盖所有结果：processing / manual / 查单失败都不会改动订单状态，
   * 只有这里能把它挪出队首。失败只告警 —— 记录失败最多让下一轮重复选中，
   * 不能中断本轮其它订单的收敛。
   *
   * @returns 累计尝试次数；读取失败时返回 null（告警文案据此省略次数）
   */
  private async markAttempted(
    orderId: number,
    orderNo: string,
  ): Promise<number | null> {
    try {
      const updated = await this.prisma.clubVoucherOrder.update({
        where: { id: orderId },
        data: {
          refundReconcileAttemptedAt: new Date(),
          refundReconcileAttempts: { increment: 1 },
        },
        select: { refundReconcileAttempts: true },
      });
      return updated.refundReconcileAttempts;
    } catch (error) {
      this.logger.warn(
        `记录补偿尝试失败（下一轮可能重复选中）orderNo=${orderNo}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return null;
    }
  }

  /**
   * 单笔收敛。
   *
   * 失败必须隔离在这一笔上：查单失败只影响当前订单，
   * 不能因为一笔商户配置错误让整轮补偿中断（其它订单还要靠它自愈）。
   */
  private async reconcileOne(
    orderId: number,
    orderNo: string,
  ): Promise<ClubVoucherRefundReconcileOutcome | 'failed'> {
    try {
      return await this.refundService.reconcileInterruptedRefund(orderId);
    } catch (error) {
      this.logger.error(
        `中断退款收敛失败，下一轮重试: orderNo=${orderNo}, reason=${
          error instanceof Error ? error.message : String(error)
        }`,
        error instanceof Error ? error.stack : undefined,
      );
      return 'failed';
    }
  }

  private count(
    summary: ClubVoucherRefundReconcileSummary,
    outcome: ClubVoucherRefundReconcileOutcome | 'failed',
  ): void {
    const key = outcome === 'manual_closed' ? 'manual' : outcome;
    summary[key] += 1;
  }

  /** 需要人工介入的结果才告警：释放占位 / 渠道异常 / 查单失败 */
  private async alertIfNeeded(
    outcome: ClubVoucherRefundReconcileOutcome | 'failed',
    orderNo: string,
    attempts: number | null,
  ): Promise<void> {
    const attemptSuffix = attempts === null ? '' : `，累计尝试 ${attempts} 次`;
    if (outcome === 'released') {
      await this.alertService.send({
        level: 'warn',
        title: '团购券退款未出款，券已恢复可用',
        content: `orderNo=${orderNo}：微信侧确认未出款，退款占位已释放，券恢复可用，请核对渠道记录`,
        suppressKey: `club-voucher-refund-released:${orderNo}`,
      });
      return;
    }
    if (outcome === 'manual') {
      await this.alertService.send({
        level: 'error',
        title: '团购券退款渠道异常，需人工处理',
        content: `orderNo=${orderNo}：微信退款状态 ABNORMAL，占位已保留（券仍不可用）${attemptSuffix}，请到商户平台核对退款`,
        suppressKey: `club-voucher-refund-manual:${orderNo}`,
      });
      return;
    }
    if (outcome === 'manual_closed') {
      await this.alertService.send({
        level: 'error',
        title: '团购券退款已关闭且券已过期，需人工处理',
        content: `orderNo=${orderNo}：微信退款状态 CLOSED（券已过期），占位已保留（券仍不可用）${attemptSuffix}，请到商户平台核对退款`,
        suppressKey: `club-voucher-refund-manual:${orderNo}`,
      });
      return;
    }
    if (outcome === 'failed') {
      await this.alertService.send({
        level: 'error',
        title: '团购券退款补偿查单失败',
        content: `orderNo=${orderNo}：本轮查单/落库失败${attemptSuffix}，已保留占位等待下一轮，请检查商户配置与微信连通性`,
        suppressKey: `club-voucher-refund-failed:${orderNo}`,
      });
    }
  }
}
