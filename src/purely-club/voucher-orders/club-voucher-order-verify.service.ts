// 团购券订单核销服务：用户端立即核销（pending → used，仅记录 verifyAt，未绑定开台会话）
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import {
  CLUB_VOUCHER_ERROR_CODE,
  clubVoucherError,
} from './club-voucher-orders.errors';
import { PrismaService, TX_TIMEOUT_MEDIUM } from '../../prisma/prisma.service';
import { formatShanghaiDateTime } from '../../shared/shanghai-time.utils';
import { ScanOrderingRealtimeService } from '../scan-ordering/scan-ordering-realtime.service';
import type { ClubCurrentContext } from '../stores/club-stores.types';
import {
  CLUB_VOUCHER_ORDER_NOT_FOUND_MESSAGE,
  CLUB_VOUCHER_REFUND_PROCESSING_MESSAGE,
  CLUB_VOUCHER_VERIFY_EXPIRED_MESSAGE,
  CLUB_VOUCHER_VERIFY_NOT_ALLOWED_MESSAGE,
} from './club-voucher-orders.constants';
import { isUnfulfilledUserVerified } from './club-voucher-order-expiry.helper';

/** 核销结果 */
export interface ClubVoucherVerifyResult {
  orderNo: string;
  status: 'used';
  verifyAt: string;
}

/** 事务内加锁读出的券订单行（列别名映射为驼峰） */
interface LockedVoucherOrderRow {
  id: number;
  orderNo: string;
  storeId: number;
  voucherCode: string | null;
  status: string;
  verifyAt: Date | string | null;
  usedAt: Date | string | null;
  usedSessionId: number | null;
  usedScanOrderId: number | null;
  usage: string | null;
  refundNo: string | null;
}

/** 数据库时钟与有效期判定结果（持锁后查询） */
interface VoucherExpiryClockRow {
  notExpired: boolean;
  nowUtc: Date | string;
}

/** 把 raw 查询的时间值归一为 Date */
const toDate = (value: Date | string | null | undefined): Date | null => {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value : new Date(value);
};

@Injectable()
export class ClubVoucherOrderVerifyService {
  private readonly logger = new Logger(ClubVoucherOrderVerifyService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly realtimeService: ScanOrderingRealtimeService,
  ) {}

  /**
   * 用户端立即核销：pending → used（verifyAt），幂等（重复核销直接返回现状）。
   *
   * 并发与到期竞态处理：
   * 1. 同一事务内先 `SELECT ... FOR UPDATE` 锁定券行：等待持锁事务释放后拿到最新已提交行；
   * 2. **拿到锁之后**再用数据库时间 `clock_timestamp()` 判定有效期（行只锁不放或修改后回滚
   *    都会在锁释放时读到最新行，避免「校验通过时未过期、等锁期间已过期仍核销成功」）；
   * 3. 校验通过后在同一事务内写入 `status = used` 与 `verify_at`，与退款占位、商家核销绑定互斥。
   *
   * 时间列是 TIMESTAMP WITHOUT TIME ZONE，写入显式转 UTC 墙钟（项目 SQL 时区规范 R1）。
   */
  async verifyVoucherOrder(
    currentContext: ClubCurrentContext,
    orderNo: string,
  ): Promise<ClubVoucherVerifyResult> {
    const outcome = await this.prisma.$transaction(
      async (tx) => {
        const lockedRows = await tx.$queryRaw<LockedVoucherOrderRow[]>`
          SELECT id,
                 order_no AS "orderNo",
                 store_id AS "storeId",
                 voucher_code AS "voucherCode",
                 status,
                 verify_at AS "verifyAt",
                 used_at AS "usedAt",
                 used_session_id AS "usedSessionId",
                 used_scan_order_id AS "usedScanOrderId",
                 usage,
                 refund_no AS "refundNo"
          FROM club_voucher_orders
          WHERE order_no = ${orderNo}
            AND user_id = ${currentContext.user.id}
          FOR UPDATE
        `;
        const order = lockedRows[0];
        if (!order) {
          throw new BadRequestException(
            clubVoucherError(
              CLUB_VOUCHER_ERROR_CODE.RESOURCE_ORDER_NOT_FOUND,
              CLUB_VOUCHER_ORDER_NOT_FOUND_MESSAGE,
            ),
          );
        }

        // 行锁已持有：再用数据库时间判定有效期（此时读到的是锁释放后的最新提交状态）
        const clockRows = await tx.$queryRaw<VoucherExpiryClockRow[]>`
          SELECT (
                   expires_at IS NULL
                   OR expires_at > (clock_timestamp() AT TIME ZONE 'UTC')
                 ) AS "notExpired",
                 (clock_timestamp() AT TIME ZONE 'UTC') AS "nowUtc"
          FROM club_voucher_orders
          WHERE id = ${order.id}
        `;
        const clock = clockRows[0];
        const nowUtc = toDate(clock?.nowUtc) ?? new Date();
        const notExpired = clock?.notExpired === true;

        // 退款占位守卫必须放在最前面（先于 used 幂等返回）：
        // 顾客自核销后发起退款（refundNo 已占位、状态可能仍是 used），另一台设备的旧页面
        // 再次提交核销时如果先走 used 幂等成功，就会误报「核销成功」；必须按退款处理中拒绝。
        if (
          order.refundNo !== null &&
          (order.status === 'pending' || order.status === 'used')
        ) {
          throw new BadRequestException(
            clubVoucherError(
              CLUB_VOUCHER_ERROR_CODE.STATUS_VERIFY_NOT_ALLOWED,
              CLUB_VOUCHER_REFUND_PROCESSING_MESSAGE,
            ),
          );
        }

        // 已核销（used）幂等返回；开台/录单履约后的 used 也视为已核销。
        // 但仅顾客确认未履约且已过期的 used 券不能继续返回成功，必须按过期拦截。
        if (order.status === 'used') {
          // 已绑定开台会话/扫码单的券不可重新核销，直接拒绝而不是返回核销成功
          if (order.usedSessionId != null || order.usedScanOrderId != null) {
            throw new BadRequestException(
              clubVoucherError(
                CLUB_VOUCHER_ERROR_CODE.STATUS_VERIFY_NOT_ALLOWED,
                '该团购券已到店履约使用，无需重复核销',
              ),
            );
          }
          const fulfillment = {
            verifyAt: toDate(order.verifyAt),
            usedAt: toDate(order.usedAt),
            usedSessionId: order.usedSessionId,
            usedScanOrderId: order.usedScanOrderId,
            usage: order.usage,
          };
          if (isUnfulfilledUserVerified(fulfillment) && !notExpired) {
            throw new BadRequestException(
              clubVoucherError(
                CLUB_VOUCHER_ERROR_CODE.RULE_VERIFY_EXPIRED,
                CLUB_VOUCHER_VERIFY_EXPIRED_MESSAGE,
              ),
            );
          }
          return {
            orderNo: order.orderNo,
            storeId: order.storeId,
            voucherCode: order.voucherCode,
            verifyAt: toDate(order.verifyAt) ?? nowUtc,
            written: false,
          };
        }
        if (order.status !== 'pending') {
          throw new BadRequestException(
            clubVoucherError(
              CLUB_VOUCHER_ERROR_CODE.STATUS_VERIFY_NOT_ALLOWED,
              CLUB_VOUCHER_VERIFY_NOT_ALLOWED_MESSAGE,
            ),
          );
        }
        // 过期校验：惰性过期只在列表/详情被读到时才翻转，未翻转的过期券状态仍是 pending，
        // 此处按锁定后的数据库时间判定，过期直接拦截（最终 UPDATE 还会再校验一次）。
        if (!notExpired) {
          throw new BadRequestException(
            clubVoucherError(
              CLUB_VOUCHER_ERROR_CODE.RULE_VERIFY_EXPIRED,
              CLUB_VOUCHER_VERIFY_EXPIRED_MESSAGE,
            ),
          );
        }

        /*
         * 持锁写入（有效期与写入使用同一个数据库时间）：
         * - 行锁已持有，校验与 UPDATE 之间仍可能跨过有效期，因此 UPDATE 语句自身
         *   必须再次用数据库时间判定有效期；
         * - 用 statement_timestamp()（同一条语句内恒定、在该语句开始时求值）同时用于
         *   WHERE 有效期判断与 SET verify_at，保证写入的核销时间不会晚于 expires_at；
         * - 与退款占位、商家核销绑定继续在数据库层互斥。
         */
        const updated = await tx.$queryRaw<Array<{ verify_at: Date | string }>>`
          UPDATE club_voucher_orders
          SET status = 'used',
              verify_at = (statement_timestamp() AT TIME ZONE 'UTC'),
              updated_at = (statement_timestamp() AT TIME ZONE 'UTC')
          WHERE id = ${order.id}
            AND status = 'pending'
            AND refund_no IS NULL
            AND used_session_id IS NULL
            AND used_scan_order_id IS NULL
            AND (
              expires_at IS NULL
              OR expires_at > (statement_timestamp() AT TIME ZONE 'UTC')
            )
          RETURNING verify_at
        `;
        if (updated.length !== 1) {
          // 写入未命中：回读最新状态区分「已过期」与其它状态变化（本事务仍持有行锁）
          const expiredRows = await tx.$queryRaw<Array<{ expired: boolean }>>`
            SELECT (
                     expires_at IS NOT NULL
                     AND expires_at <= (statement_timestamp() AT TIME ZONE 'UTC')
                   ) AS expired
            FROM club_voucher_orders
            WHERE id = ${order.id}
          `;
          if (expiredRows[0]?.expired === true) {
            throw new BadRequestException(
              clubVoucherError(
                CLUB_VOUCHER_ERROR_CODE.RULE_VERIFY_EXPIRED,
                CLUB_VOUCHER_VERIFY_EXPIRED_MESSAGE,
              ),
            );
          }
          throw new BadRequestException(
            clubVoucherError(
              CLUB_VOUCHER_ERROR_CODE.STATUS_VERIFY_NOT_ALLOWED,
              CLUB_VOUCHER_VERIFY_NOT_ALLOWED_MESSAGE,
            ),
          );
        }
        return {
          orderNo: order.orderNo,
          storeId: order.storeId,
          voucherCode: order.voucherCode,
          verifyAt: toDate(updated[0]?.verify_at) ?? nowUtc,
          written: true,
        };
      },
      { timeout: TX_TIMEOUT_MEDIUM },
    );

    if (outcome.written) {
      this.logger.log(`团购券用户端核销成功: orderNo=${outcome.orderNo}`);
      // 核销成功广播：store 房间（商家端查看订单页实时变已消费）+ voucher-order 房间与 native 订阅者（purelyClub 详情页）
      this.realtimeService.publishVoucherOrderStatusChanged({
        storeId: outcome.storeId,
        orderNo: outcome.orderNo,
        voucherCode: outcome.voucherCode ?? '',
        status: 'used',
        usedAt: outcome.verifyAt.toISOString(),
      });
    }
    return {
      orderNo: outcome.orderNo,
      status: 'used',
      verifyAt: this.formatDateTime(outcome.verifyAt),
    };
  }

  /** 上海墙钟 `YYYY-MM-DD HH:mm`，统一走共享工具，避免两处手工 +8h 口径漂移。 */
  private formatDateTime(date: Date): string {
    return formatShanghaiDateTime(date.getTime());
  }
}
