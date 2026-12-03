// 自助下单未支付订单补偿：服务端主动查单，把「微信已扣款、回调没到」的订单补落账
//
// 背景：支付成功依赖三条路径之一下发商家端 `self_order.created` ——
// 微信回调（实时但可能丢失）、C 端返回小程序后的主动查单、以及本补偿任务。
// 回调与主动查单都失效时（隧道不可达 + 顾客直接退出小程序），
// 商家端要等顾客点「返回商家」才看得到加单，空间账单也会少算金额。
// 本任务按短周期主动查单，支付成功后由落账链路照常广播，与扫码点餐同口径。
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { CLUB_CHANNEL_WECHAT_JSAPI } from '../payments/club-payment-channels.constants';
import { ClubSelfOrderingWechatVerifyService } from './club-self-ordering-wechat-verify.service';
import { IN_FLIGHT_ATTEMPT_STATUSES } from './club-self-ordering-payment.types';

/** 单轮最多核对的订单数 */
const DEFAULT_BATCH_SIZE = 20;

/** 只核对最近 N 分钟内创建的未支付单：超出窗口的订单已无补账价值 */
const DEFAULT_WINDOW_MINUTES = 30;

/** 创建后至少等待多久才核对，避免与用户正在进行的支付抢同一笔 */
const DEFAULT_MIN_AGE_SECONDS = 10;

/** 同一订单两次主动查单的最小间隔（秒）：防止弃单长期占用商户查单接口 */
const VERIFY_SLOT_TTL_SECONDS = 20;

/** Redis 节流降级日志的最小间隔（毫秒）：连接抖动时避免每分钟刷屏 */
const SLOT_ERROR_LOG_INTERVAL_MS = 60_000;

/** 单轮补偿结果 */
export interface SelfOrderingPaymentReconcileSummary {
  /** 命中窗口的未支付订单数 */
  scanned: number;
  /** 核对通过并补落账（已广播商家端新订单事件） */
  settled: number;
  /** 微信侧仍未支付 */
  unsettled: number;
  /** 命中查单节流，本轮跳过 */
  throttled: number;
  /** 查单/落账异常，下一轮重试 */
  failed: number;
}

@Injectable()
export class ClubSelfOrderingPaymentReconcileService {
  private readonly logger = new Logger(
    ClubSelfOrderingPaymentReconcileService.name,
  );

  /** 上次打印「节流不可用」告警的时间（毫秒），仅用于降噪 */
  private lastSlotErrorLogAt = 0;

  /** Redis 不可用时的进程内节流兜底（key → 上次放行时间戳） */
  private readonly localSlots = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    private readonly redisService: RedisService,
    private readonly wechatVerifyService: ClubSelfOrderingWechatVerifyService,
  ) {}

  /** 执行一轮补偿：扫描近期未支付的自助下单订单 → 逐笔查单 → 已支付则补落账并广播 */
  async reconcile(): Promise<SelfOrderingPaymentReconcileSummary> {
    const startedAt = Date.now();
    const batchSize =
      this.configService.get<number>(
        'app.selfOrderingPaymentReconcileBatchSize',
      ) ?? DEFAULT_BATCH_SIZE;
    const windowMinutes =
      this.configService.get<number>(
        'app.selfOrderingPaymentReconcileWindowMinutes',
      ) ?? DEFAULT_WINDOW_MINUTES;
    const minAgeSeconds =
      this.configService.get<number>(
        'app.selfOrderingPaymentReconcileMinAgeSeconds',
      ) ?? DEFAULT_MIN_AGE_SECONDS;

    const now = Date.now();
    const rows = await this.prisma.selfOrder.findMany({
      where: {
        status: 'pending_payment',
        paymentStatus: 'unpaid',
        deletedAt: null,
        // 只核对还有在途微信支付尝试的订单：余额支付在请求内同步落账，
        // 没有微信尝试的未支付单不存在补账可能
        paymentAttempts: {
          some: {
            paymentChannel: CLUB_CHANNEL_WECHAT_JSAPI,
            status: { in: IN_FLIGHT_ATTEMPT_STATUSES },
          },
        },
        createdAt: {
          gte: new Date(now - windowMinutes * 60_000),
          lt: new Date(now - minAgeSeconds * 1000),
        },
      },
      orderBy: { createdAt: 'asc' },
      take: Math.max(1, batchSize),
      select: { id: true, clubUserId: true },
    });

    const summary: SelfOrderingPaymentReconcileSummary = {
      scanned: rows.length,
      settled: 0,
      unsettled: 0,
      throttled: 0,
      failed: 0,
    };

    for (const row of rows) {
      await this.reconcileOne(row.id, row.clubUserId, summary);
    }

    if (summary.settled > 0 || summary.failed > 0) {
      this.logger.log(
        `[self-ordering-payment-reconcile] scanned=${summary.scanned} ` +
          `settled=${summary.settled} unsettled=${summary.unsettled} ` +
          `throttled=${summary.throttled} failed=${summary.failed} ` +
          `durationMs=${Date.now() - startedAt}`,
      );
    }
    return summary;
  }

  /**
   * 单笔核对。
   *
   * 失败必须隔离：一笔商户配置错误不能让整轮补偿中断，其它订单还要靠这一轮落账。
   */
  private async reconcileOne(
    orderId: number,
    clubUserId: number,
    summary: SelfOrderingPaymentReconcileSummary,
  ): Promise<void> {
    if (!(await this.acquireVerifySlot(orderId))) {
      summary.throttled += 1;
      return;
    }

    try {
      const settled = await this.wechatVerifyService.verifyAndSettle(
        clubUserId,
        orderId,
      );
      if (settled) {
        summary.settled += 1;
        this.logger.log(
          `[self-ordering-payment-reconcile] 支付成功但回调缺失，已补落账: orderId=${orderId}`,
        );
        return;
      }
      summary.unsettled += 1;
    } catch (error: unknown) {
      summary.failed += 1;
      this.logger.error(
        `[self-ordering-payment-reconcile] 核对失败，下一轮重试: orderId=${orderId}, reason=${
          error instanceof Error ? error.message : String(error)
        }`,
        error instanceof Error ? error.stack : undefined,
      );
    }
  }

  /**
   * 订单级查单节流：同一订单 20 秒内只主动查一次。
   *
   * 节流是**优化**，不是正确性依赖：Redis 不可用时退回进程内节流继续补账，
   * 绝不因为节流失败就跳过查单（否则「节流故障」会被放大成「支付成功却不通知商家」）。
   */
  private async acquireVerifySlot(orderId: number): Promise<boolean> {
    const key = `club:self-order-payment-reconcile:${orderId}`;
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
      `[self-ordering-payment-reconcile] Redis 节流不可用，已切进程内节流继续补账: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}
