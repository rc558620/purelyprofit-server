// 团购券未支付订单补偿：服务端主动查单，把「微信已扣款、回调没到」的订单补落账
//
// 背景：支付成功依赖两条路径之一下发 `voucher_order.created` ——
// 微信回调（实时但可能丢失：隧道不可达、重投耗尽）与 C 端返回小程序后的主动查单。
// 回调丢失时，商家端要等用户点「返回商家」才看得到新订单，
// 而用户可能直接退出小程序，订单会一直停在 unpaid。
// 本任务按短周期主动查单，支付成功后由结算链路照常广播新订单事件。
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { CLUB_CHANNEL_BALANCE } from '../payments/club-payment-channels.constants';
import { ClubVoucherOrderWechatVerifyService } from './club-voucher-order-wechat-verify.service';

/** 单轮最多核对的订单数 */
const DEFAULT_BATCH_SIZE = 20;

/** 只核对最近 N 分钟内创建的草稿：超出窗口的未支付单已无补账价值 */
const DEFAULT_WINDOW_MINUTES = 30;

/** 创建后至少等待多久才核对，避免与用户正在进行的支付抢同一笔 */
const DEFAULT_MIN_AGE_SECONDS = 10;

/** 同一订单两次主动查单的最小间隔（秒）：防止弃单长期占用商户查单接口 */
const VERIFY_SLOT_TTL_SECONDS = 30;

/** Redis 节流降级日志的最小间隔（毫秒）：连接抖动时避免每分钟刷屏 */
const SLOT_ERROR_LOG_INTERVAL_MS = 60_000;

/**
 * 超时未支付预留的释放阈值（分钟）。
 *
 * 释放前会先关闭微信侧支付单（关单后用户无法再付款），所以这个窗口只决定
 * 「预留库存被占用多久」，不影响资金安全。30 分钟与对账窗口保持一致：
 * 超过该窗口的订单已不再补账，库存也没有继续占用的价值。
 */
const RESERVATION_RELEASE_AFTER_MINUTES = 30;

/** 单轮补偿结果 */
export interface ClubVoucherPaymentReconcileSummary {
  /** 命中窗口的未支付订单数 */
  scanned: number;
  /** 核对通过并补落账（已广播新订单事件） */
  settled: number;
  /** 微信侧仍未支付 */
  unsettled: number;
  /** 命中查单节流，本轮跳过 */
  throttled: number;
  /** 查单/落账异常，下一轮重试 */
  failed: number;
  /** 超时未支付、已关单并释放预留库存的订单数 */
  released: number;
}

@Injectable()
export class ClubVoucherPaymentReconcileService {
  private readonly logger = new Logger(ClubVoucherPaymentReconcileService.name);

  /** 上次打印「节流不可用」告警的时间（毫秒），仅用于降噪 */
  private lastSlotErrorLogAt = 0;

  /** Redis 不可用时的进程内节流兜底（key → 上次放行时间戳） */
  private readonly localSlots = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    private readonly redisService: RedisService,
    private readonly wechatVerifyService: ClubVoucherOrderWechatVerifyService,
  ) {}

  /** 执行一轮补偿：扫描近期未支付草稿 → 逐笔查单 → 已支付则补落账并广播 */
  async reconcile(): Promise<ClubVoucherPaymentReconcileSummary> {
    const startedAt = Date.now();
    const batchSize =
      this.configService.get<number>(
        'app.clubVoucherPaymentReconcileBatchSize',
      ) ?? DEFAULT_BATCH_SIZE;
    const windowMinutes =
      this.configService.get<number>(
        'app.clubVoucherPaymentReconcileWindowMinutes',
      ) ?? DEFAULT_WINDOW_MINUTES;
    const minAgeSeconds =
      this.configService.get<number>(
        'app.clubVoucherPaymentReconcileMinAgeSeconds',
      ) ?? DEFAULT_MIN_AGE_SECONDS;

    const now = Date.now();
    const rows = await this.prisma.clubVoucherOrder.findMany({
      where: {
        status: 'unpaid',
        // 余额支付在下单请求内同步落账，未支付只可能是失败单，不存在「微信已扣款」场景
        paymentChannel: { not: CLUB_CHANNEL_BALANCE },
        createdAt: {
          gte: new Date(now - windowMinutes * 60_000),
          lt: new Date(now - minAgeSeconds * 1000),
        },
      },
      orderBy: { createdAt: 'asc' },
      take: Math.max(1, batchSize),
      select: { orderNo: true },
    });

    const summary: ClubVoucherPaymentReconcileSummary = {
      scanned: rows.length,
      settled: 0,
      unsettled: 0,
      throttled: 0,
      failed: 0,
      released: 0,
    };

    for (const row of rows) {
      await this.reconcileOne(row.orderNo, summary);
    }

    // 未支付补偿之后，再收掉「超时仍未支付」的单：关单 → 释放建单预留的库存。
    // 顺序必须在补落账之后：先查单，避免把「其实已付款、只是回调没到」的单当成弃单关掉。
    summary.released = await this.releaseExpiredReservations(now);

    if (summary.settled > 0 || summary.failed > 0 || summary.released > 0) {
      this.logger.log(
        `[club-voucher-payment-reconcile] scanned=${summary.scanned} ` +
          `settled=${summary.settled} unsettled=${summary.unsettled} ` +
          `throttled=${summary.throttled} failed=${summary.failed} ` +
          `released=${summary.released} ` +
          `durationMs=${Date.now() - startedAt}`,
      );
    }
    return summary;
  }

  /**
   * 单笔核对。
   *
   * 失败必须隔离：一笔商户配置错误不能让整轮补偿中断，
   * 其它订单还要靠这一轮落账。
   */
  private async reconcileOne(
    orderNo: string,
    summary: ClubVoucherPaymentReconcileSummary,
  ): Promise<void> {
    if (!(await this.acquireVerifySlot(orderNo))) {
      summary.throttled += 1;
      return;
    }

    try {
      const settled =
        await this.wechatVerifyService.verifyAndSettleByOrderNo(orderNo);
      if (settled) {
        summary.settled += 1;
        this.logger.log(
          `[club-voucher-payment-reconcile] 支付成功但回调缺失，已补落账: orderNo=${orderNo}`,
        );
        return;
      }
      summary.unsettled += 1;
    } catch (error) {
      summary.failed += 1;
      this.logger.error(
        `[club-voucher-payment-reconcile] 核对失败，下一轮重试: orderNo=${orderNo}, reason=${
          error instanceof Error ? error.message : String(error)
        }`,
        error instanceof Error ? error.stack : undefined,
      );
    }
  }

  /**
   * 订单级查单节流：同一订单 30 秒内只主动查一次。
   *
   * 节流是优化而非正确性依赖：Redis 不可用时退回进程内节流继续补账，
   * 否则「节流故障」会被放大成「支付成功却不落账」。
   */
  private async acquireVerifySlot(orderNo: string): Promise<boolean> {
    const key = `club:voucher-payment-reconcile:${orderNo}`;
    try {
      return await this.redisService.setIfAbsent(
        key,
        String(Date.now()),
        VERIFY_SLOT_TTL_SECONDS,
      );
    } catch (error: unknown) {
      this.logSlotErrorOnce(error);
      return this.acquireLocalSlot(key);
    }
  }

  /** 进程内节流：Redis 故障期间的兜底，保证同一订单仍不会被每轮重复查单 */
  private acquireLocalSlot(key: string): boolean {
    const now = Date.now();
    const windowMs = VERIFY_SLOT_TTL_SECONDS * 1000;
    const last = this.localSlots.get(key);
    if (last !== undefined && now - last < windowMs) return false;
    this.localSlots.set(key, now);
    if (this.localSlots.size > 500) {
      for (const [slotKey, at] of this.localSlots) {
        if (now - at >= windowMs) this.localSlots.delete(slotKey);
      }
    }
    return true;
  }

  /** 节流不可用告警降噪：一分钟内只打一条 */
  private logSlotErrorOnce(error: unknown): void {
    const now = Date.now();
    if (now - this.lastSlotErrorLogAt < SLOT_ERROR_LOG_INTERVAL_MS) return;
    this.lastSlotErrorLogAt = now;
    this.logger.warn(
      `[club-voucher-payment-reconcile] Redis 节流不可用，已切进程内节流继续补账: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  /**
   * 释放超时未支付订单的库存预留。
   *
   * 关单失败（网络 / 未预期错误码）必须跳过而不是强释放：微信侧仍可支付时
   * 释放库存会让「钱收了但没券」重现。失败单留给下一轮重试。
   */
  private async releaseExpiredReservations(now: number): Promise<number> {
    const rows = await this.prisma.clubVoucherOrder.findMany({
      where: {
        status: 'unpaid',
        // 库存预留或积分预占任一存在都要扫描：积分预占与库存同口径，
        // 漏扫会让「积分已扣、券没出」的单永远拿不回积分
        OR: [
          { stockReservedQuantity: { gt: 0 } },
          { pointsReservedAt: { not: null } },
        ],
        createdAt: {
          lt: new Date(now - RESERVATION_RELEASE_AFTER_MINUTES * 60_000),
        },
      },
      orderBy: { createdAt: 'asc' },
      take: DEFAULT_BATCH_SIZE,
      select: { orderNo: true },
    });

    let released = 0;
    for (const row of rows) {
      try {
        const done = await this.wechatVerifyService.closeAndReleaseUnpaid(
          row.orderNo,
        );
        if (done) {
          released += 1;
          this.logger.log(
            `[club-voucher-payment-reconcile] 超时未支付，已关单并释放预留（库存/积分）: orderNo=${row.orderNo}`,
          );
        }
      } catch (error) {
        this.logger.error(
          `[club-voucher-payment-reconcile] 关单/释放预留失败，下一轮重试: orderNo=${row.orderNo}, reason=${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
    return released;
  }
}
