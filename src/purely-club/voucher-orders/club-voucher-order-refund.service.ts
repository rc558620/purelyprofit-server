// 团购券订单退款服务：pending / used-未开台 可退；按支付渠道原路退回（微信/储值余额）+ 积分退回 + 库存回补（幂等）
//
// 职责边界：本文件只裁决「能不能退」与「退款编排（占位 → 出款 → 终态）」；
// 事务落库在 club-voucher-order-refund-settlement.helper.ts，
// 账目回补（积分 / 库存 / 余额 / 等级）在 club-voucher-order-refund-restore.helper.ts。
import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import {
  CLUB_VOUCHER_ERROR_CODE,
  clubVoucherError,
  type ClubVoucherErrorPayload,
} from './club-voucher-orders.errors';
import type { ClubVoucherOrder } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { isBalancePaymentChannel } from '../payments/club-payment-channels.constants';
import { formatShanghaiDateTime } from '../../shared/shanghai-time.utils';
import {
  ClubWechatRefundService,
  type WechatRefundResult,
} from '../payments/club-wechat-refund.service';
import { ScanOrderingRealtimeService } from '../scan-ordering/scan-ordering-realtime.service';
import type { ClubCurrentContext } from '../stores/club-stores.types';
import {
  claimRefundSlot,
  releaseRefundSlot,
  settleRefundTerminal,
  type RefundOperator,
} from './club-voucher-order-refund-settlement.helper';
import { publishVoucherRefunded } from './club-voucher-refund-realtime.helper';
import {
  CLUB_VOUCHER_ORDER_NOT_FOUND_MESSAGE,
  CLUB_VOUCHER_REFUND_EXPIRED_MESSAGE,
  CLUB_VOUCHER_REFUND_FAILED_MESSAGE,
  CLUB_VOUCHER_REFUND_NOT_ALLOWED_MESSAGE,
  CLUB_VOUCHER_REFUND_PROCESSING_MESSAGE,
  CLUB_VOUCHER_REFUND_UNKNOWN_MESSAGE,
  CLUB_VOUCHER_REFUND_USED_SESSION_MESSAGE,
} from './club-voucher-orders.constants';

/**
 * 退款受理后的补查次数与间隔。
 *
 * 微信常先返回 PROCESSING、几秒后才 SUCCESS。若直接抛「处理中」，
 * 用户侧会先看到退款失败/待接单，商家还能继续操作这张券，
 * 直到补偿任务（分钟级）才收敛 —— 这是最容易被投诉的窗口。
 */
const REFUND_PROCESSING_POLL_ATTEMPTS = 3;
const REFUND_PROCESSING_POLL_DELAY_MS = 1_000;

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
interface SettledOrderSnapshot {
  orderNo: string;
  voucherCode: string | null;
  paidAmountFen: number;
  refundAt: Date | null;
  refundAmountFen: number | null;
  rejectedAt: Date | null;
  rejectedByStaffName: string | null;
}

/** 退款编排共用参数：只有文案与拒绝信息在两条链路之间不同 */
interface RefundSettlementOptions {
  /** 微信退款单备注 */
  reason: string;
  /** 成功日志前缀 */
  logLabel: string;
  /** 并发抢占失败时抛给前端的业务异常载荷（文案 + 稳定业务码） */
  conflict: ClubVoucherErrorPayload;
  /** 商家拒绝接单时写入的经办人信息 */
  rejectBy?: RefundOperator;
}

@Injectable()
export class ClubVoucherOrderRefundService {
  private readonly logger = new Logger(ClubVoucherOrderRefundService.name);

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
    const order = await this.prisma.clubVoucherOrder.findFirst({
      where: { orderNo, userId: currentContext.user.id },
    });
    if (!order) {
      throw new BadRequestException(
        clubVoucherError(
          CLUB_VOUCHER_ERROR_CODE.RESOURCE_ORDER_NOT_FOUND,
          CLUB_VOUCHER_ORDER_NOT_FOUND_MESSAGE,
        ),
      );
    }

    // 幂等：已退款直接返回数据库中的退款结果
    if (order.status === 'refunded') {
      return this.toRefundResult(this.toSnapshot(order));
    }

    await this.runRefund(order, {
      reason: '用户主动退款',
      logLabel: '团购券退款成功',
      conflict: clubVoucherError(
        CLUB_VOUCHER_ERROR_CODE.STATUS_REFUND_USED_SESSION,
        CLUB_VOUCHER_REFUND_USED_SESSION_MESSAGE,
      ),
    });

    const latest = await this.reloadOrder(order.id);
    // 事务提交成功后才广播退款事件：store 房间（商家端订单页实时刷新）+ voucher-order 房间与 native 订阅者（purelyClub 详情页）
    publishVoucherRefunded(this.realtimeService, order.storeId, latest);
    return this.toRefundResult(latest);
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
    const order = await this.prisma.clubVoucherOrder.findFirst({
      where: { orderNo: params.orderNo, storeId: params.storeId },
    });
    if (!order) {
      throw new BadRequestException(
        clubVoucherError(
          CLUB_VOUCHER_ERROR_CODE.RESOURCE_ORDER_NOT_FOUND,
          CLUB_VOUCHER_ORDER_NOT_FOUND_MESSAGE,
        ),
      );
    }

    // 幂等：已退款直接返回数据库中的拒单/退款信息，不再用当前操作人补归因
    if (order.status === 'refunded') {
      return this.toRejectResult(this.toSnapshot(order));
    }

    await this.runRefund(order, {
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
    });

    return this.toRejectResult(await this.reloadOrder(order.id));
  }

  // ─── 退款编排：占位 → 出款 → 终态 ─────────────────────────────────────────

  /**
   * 退款编排入口。
   *
   * 顺序固定为「先占位、再出款、最后落终态」：
   * 反过来的话，微信已出款而本地占位失败时，券仍可开台/核销，钱券两失。
   */
  private async runRefund(
    order: ClubVoucherOrder,
    options: RefundSettlementOptions,
  ): Promise<void> {
    const refundNo = this.buildRefundNo(order.orderNo);

    // 上次退款中断（占位已写入但未落终态）：先按渠道终态补齐。
    // 这里刻意不看有效期——钱可能已经出款，拒绝补齐会让订单永远停在「退款中」。
    if (order.refundNo !== null) {
      await this.resumeRefund(order, refundNo, options);
      return;
    }

    this.assertRefundable(order);

    // 余额支付没有远程出款，占位与终态可以合并在一个事务里，失败即整体回滚
    if (isBalancePaymentChannel(order.paymentChannel)) {
      await settleRefundTerminal(this.prisma, order, {
        orderId: order.id,
        orderNo: order.orderNo,
        paidAmountFen: order.paidAmountFen,
        channel: 'balance',
        refundNo,
        rejectBy: options.rejectBy,
        slotClaimed: false,
        conflict: options.conflict,
      });
      this.logger.log(
        `${options.logLabel}: orderNo=${order.orderNo}, refundNo=${refundNo}, 金额=${order.paidAmountFen}分, 渠道=balance`,
      );
      return;
    }

    await this.startWechatRefund(order, refundNo, options);
  }

  /**
   * 微信渠道：占位成功后才发起退款。
   *
   * - SUCCESS：落终态
   * - PROCESSING：保持占位，不落终态，等待重试时查单补齐
   * - ABNORMAL / CLOSED / UNKNOWN：确认未出款，释放占位后允许重试
   * - 请求异常：结果未知，保持占位（宁可券不可用，也不能钱券两失）
   */
  private async startWechatRefund(
    order: ClubVoucherOrder,
    refundNo: string,
    options: RefundSettlementOptions,
  ): Promise<void> {
    const claimed = await claimRefundSlot(
      this.prisma,
      order.id,
      refundNo,
      options.rejectBy,
    );
    if (!claimed) {
      throw new BadRequestException(options.conflict);
    }
    // 占位即广播：商家端/顾客端据此立即把订单切到「退款处理中」并禁用操作，
    // 不能等渠道返回终态——微信可能几分钟才 SUCCESS，这段窗口是真实可操作风险。
    this.publishRefundState(order, 'refunding');

    let result: WechatRefundResult;
    try {
      result = await this.clubWechatRefundService.requestRefund({
        storeId: order.storeId,
        orderNo: order.orderNo,
        refundNo,
        totalFen: order.paidAmountFen,
        refundFen: order.paidAmountFen,
        reason: options.reason,
      });
      // 微信常先回「受理中」再秒级完成：当场补查几次，
      // 让「钱已到账」和本地状态在同一请求内收敛，避免用户看到几分钟的假待接单。
      result = await this.pollRefundUntilSettled(result, order, refundNo);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `团购券退款请求结果未知，保留退款占位等待核对: orderNo=${order.orderNo}, refundNo=${refundNo}, ${detail}`,
      );
      throw new InternalServerErrorException(
        clubVoucherError(
          CLUB_VOUCHER_ERROR_CODE.STATUS_ORDER_PROCESSING,
          CLUB_VOUCHER_REFUND_UNKNOWN_MESSAGE,
        ),
      );
    }

    if (result.status === 'SUCCESS') {
      await settleRefundTerminal(this.prisma, order, {
        orderId: order.id,
        orderNo: order.orderNo,
        paidAmountFen: order.paidAmountFen,
        channel: 'wechat',
        refundNo,
        rejectBy: options.rejectBy,
        slotClaimed: true,
        conflict: options.conflict,
      });
      this.logger.log(
        `${options.logLabel}: orderNo=${order.orderNo}, refundNo=${refundNo}, 金额=${order.paidAmountFen}分, 渠道=wechat, 微信退款单=${result.refundId}`,
      );
      return;
    }

    if (result.status === 'PROCESSING') {
      this.logger.warn(
        `团购券退款受理未完成，保持占位等待查单: orderNo=${order.orderNo}, refundNo=${refundNo}, 微信退款单=${result.refundId}`,
      );
      throw new BadRequestException(
        clubVoucherError(
          CLUB_VOUCHER_ERROR_CODE.STATUS_ORDER_PROCESSING,
          CLUB_VOUCHER_REFUND_PROCESSING_MESSAGE,
        ),
      );
    }

    // ABNORMAL / UNKNOWN 一律保留占位：
    // - ABNORMAL 需要人工处理，释放占位会让券恢复可用，可能「钱在异常流程、券又被消费」；
    // - UNKNOWN 表示结果未知，把未确认当成未出款同样可能钱券两失。
    // 两者都交给补偿任务/退款回调继续收敛，与 ClubVoucherRefundConvergenceService 同口径。
    if (result.status === 'ABNORMAL' || result.status === 'UNKNOWN') {
      this.logger.error(
        `团购券退款结果异常，保留占位等待人工/补偿核对: orderNo=${order.orderNo}, refundNo=${refundNo}, 渠道状态=${result.status}`,
      );
      throw new BadRequestException(
        clubVoucherError(
          CLUB_VOUCHER_ERROR_CODE.STATUS_ORDER_PROCESSING,
          CLUB_VOUCHER_REFUND_UNKNOWN_MESSAGE,
        ),
      );
    }

    // CLOSED / NOT_FOUND：微信明确未出款，可以安全释放占位并清掉拒单归因
    await releaseRefundSlot(this.prisma, order.id, refundNo);
    // 占位释放＝券恢复可用：广播回退状态，否则页面会一直停在「退款处理中」
    this.publishRefundState(order, 'pending');
    this.logger.error(
      `团购券退款未成功，已释放占位: orderNo=${order.orderNo}, refundNo=${refundNo}, 渠道状态=${result.status}`,
    );
    throw new BadRequestException(
      clubVoucherError(
        CLUB_VOUCHER_ERROR_CODE.STATUS_REFUND_NOT_ALLOWED,
        CLUB_VOUCHER_REFUND_FAILED_MESSAGE,
      ),
    );
  }

  /**
   * 广播退款状态变化（refunding / pending）。
   *
   * 只用于驱动两端回源刷新：占位写入与释放都不会改变 status 字段，
   * 若不广播，商家端会一直停在「未确认」且按钮可点，直到退款落终态。
   */
  private publishRefundState(
    order: ClubVoucherOrder,
    status: 'refunding' | 'pending',
  ): void {
    this.realtimeService.publishVoucherOrderStatusChanged({
      storeId: order.storeId,
      orderNo: order.orderNo,
      voucherCode: order.voucherCode ?? '',
      status,
    });
  }

  /**
   * 渠道回「受理中」时的短轮询：最多补查 {@link REFUND_PROCESSING_POLL_ATTEMPTS} 次。
   *
   * 补查失败不改变结论（仍是处理中），直接返回当前结果交给补偿任务，
   * 绝不因为一次查单异常就释放占位或臆断成功。
   */
  private async pollRefundUntilSettled(
    initial: WechatRefundResult,
    order: ClubVoucherOrder,
    refundNo: string,
  ): Promise<WechatRefundResult> {
    let result = initial;

    for (
      let attempt = 0;
      attempt < REFUND_PROCESSING_POLL_ATTEMPTS &&
      result.status === 'PROCESSING';
      attempt += 1
    ) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, REFUND_PROCESSING_POLL_DELAY_MS);
      });
      try {
        result = await this.clubWechatRefundService.queryRefund({
          storeId: order.storeId,
          orderNo: order.orderNo,
          refundNo,
        });
      } catch (error) {
        this.logger.warn(
          `退款补查失败，保持占位交给补偿任务: orderNo=${order.orderNo}, refundNo=${refundNo}, reason=${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        return result;
      }
    }

    return result;
  }

  /** 中断恢复：占位已存在时，先查单确认终态，只有 SUCCESS 才落「已退款」 */
  private async resumeRefund(
    order: ClubVoucherOrder,
    refundNo: string,
    options: RefundSettlementOptions,
  ): Promise<void> {
    // 已有占位说明上一次中断：先广播「处理中」，让两端页面立刻进入只读态
    this.publishRefundState(order, 'refunding');

    // 余额渠道无外部出款，占位残留只会来自历史数据，直接补齐终态即可
    const channel = isBalancePaymentChannel(order.paymentChannel)
      ? 'balance'
      : 'wechat';

    if (channel === 'wechat') {
      const current = await this.clubWechatRefundService.queryRefund({
        storeId: order.storeId,
        orderNo: order.orderNo,
        refundNo,
      });

      // 异常/未知状态保留占位：与收敛服务一致，释放占位会让券重新可核销，
      // 而渠道侧的钱可能已经在异常流程或已出款，必须留给人工或下一次收敛。
      if (current.status === 'ABNORMAL' || current.status === 'UNKNOWN') {
        this.logger.error(
          `中断退款渠道状态未确定，保留占位等待核对: orderNo=${order.orderNo}, refundNo=${refundNo}, 渠道状态=${current.status}`,
        );
        throw new BadRequestException(
          clubVoucherError(
            CLUB_VOUCHER_ERROR_CODE.STATUS_ORDER_PROCESSING,
            CLUB_VOUCHER_REFUND_UNKNOWN_MESSAGE,
          ),
        );
      }

      // CLOSED / NOT_FOUND：渠道明确未出款，释放占位并清掉拒单归因
      if (current.status === 'CLOSED' || current.status === 'NOT_FOUND') {
        await releaseRefundSlot(this.prisma, order.id, refundNo);
        this.publishRefundState(order, 'pending');
        this.logger.error(
          `中断退款确认未成功，已释放占位: orderNo=${order.orderNo}, refundNo=${refundNo}, 渠道状态=${current.status}`,
        );
        throw new BadRequestException(
          clubVoucherError(
            CLUB_VOUCHER_ERROR_CODE.STATUS_REFUND_NOT_ALLOWED,
            CLUB_VOUCHER_REFUND_FAILED_MESSAGE,
          ),
        );
      }

      if (current.status !== 'SUCCESS') {
        throw new BadRequestException(
          clubVoucherError(
            CLUB_VOUCHER_ERROR_CODE.STATUS_ORDER_PROCESSING,
            CLUB_VOUCHER_REFUND_PROCESSING_MESSAGE,
          ),
        );
      }
    }

    await settleRefundTerminal(this.prisma, order, {
      orderId: order.id,
      orderNo: order.orderNo,
      paidAmountFen: order.paidAmountFen,
      channel,
      refundNo,
      rejectBy: options.rejectBy,
      slotClaimed: true,
      conflict: options.conflict,
    });
    this.logger.log(
      `${options.logLabel}（中断补齐）: orderNo=${order.orderNo}, refundNo=${refundNo}, 渠道=${channel}`,
    );
  }

  // ─── 可退校验 ─────────────────────────────────────────────────────────────

  /**
   * 可退状态校验。
   *
   * 过期券不可退：expiresAt 已到但尚未被惰性翻转的单（用户从未打开过列表/详情）同样拒绝，
   * 否则同一张券会「看过详情页就不能退、没看过就能退」，退款资格不确定。
   */
  private assertRefundable(order: ClubVoucherOrder): void {
    // 可退状态：pending（待使用）、used-未开台（已核销但未绑定开台会话）
    if (order.status === 'used' && order.usedSessionId !== null) {
      throw new BadRequestException(
        clubVoucherError(
          CLUB_VOUCHER_ERROR_CODE.STATUS_REFUND_USED_SESSION,
          CLUB_VOUCHER_REFUND_USED_SESSION_MESSAGE,
        ),
      );
    }
    if (order.status !== 'pending' && order.status !== 'used') {
      throw new BadRequestException(
        clubVoucherError(
          CLUB_VOUCHER_ERROR_CODE.STATUS_REFUND_NOT_ALLOWED,
          CLUB_VOUCHER_REFUND_NOT_ALLOWED_MESSAGE,
        ),
      );
    }
    if (order.expiresAt && order.expiresAt < new Date()) {
      throw new BadRequestException(
        clubVoucherError(
          CLUB_VOUCHER_ERROR_CODE.RULE_REFUND_EXPIRED,
          CLUB_VOUCHER_REFUND_EXPIRED_MESSAGE,
        ),
      );
    }
  }

  // ─── 结果回读与工具 ───────────────────────────────────────────────────────

  /** 从数据库回读落库结果：对外字段一律以持久化值为准，不做本地推测 */
  private async reloadOrder(orderId: number): Promise<SettledOrderSnapshot> {
    const latest = await this.prisma.clubVoucherOrder.findUnique({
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
  private toSnapshot(order: ClubVoucherOrder): SettledOrderSnapshot {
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

  private toRefundResult(
    snapshot: SettledOrderSnapshot,
  ): ClubVoucherRefundResult {
    return {
      orderNo: snapshot.orderNo,
      status: 'refunded',
      refundAt: this.formatDateTime(snapshot.refundAt ?? new Date()),
      refundAmountFen: snapshot.refundAmountFen ?? snapshot.paidAmountFen,
    };
  }

  private toRejectResult(
    snapshot: SettledOrderSnapshot,
  ): ClubVoucherMerchantRejectResult {
    return {
      orderNo: snapshot.orderNo,
      voucherCode: snapshot.voucherCode ?? '',
      status: 'refunded',
      refundAt: this.formatDateTime(snapshot.refundAt ?? new Date()),
      refundAmountFen: snapshot.refundAmountFen ?? snapshot.paidAmountFen,
      // 以数据库为准：没有拒单记录（顾客自行退款）就返回 null，
      // 否则前端会把退款时间当成「商家拒单」渲染成当前员工的操作
      rejectedAt: snapshot.rejectedAt
        ? this.formatDateTime(snapshot.rejectedAt)
        : null,
      rejectedByStaffName: snapshot.rejectedByStaffName,
    };
  }

  /**
   * 生成退款单号：RF + 订单号（微信 out_refund_no，同一订单恒定不变）。
   * 必须由订单号确定性派生——随机值会让并发的两笔退款或失败重试在微信侧被当成多笔
   * 不同退款：只有一笔能落到 DB，其余要么重复出款，要么「钱已退而订单状态未变更」。
   */
  private buildRefundNo(orderNo: string): string {
    return `RF${orderNo.replace(/[^A-Za-z0-9_-]/g, '')}`;
  }

  /** 上海墙钟 `YYYY-MM-DD HH:mm`，与核销链路共用同一份共享工具。 */
  private formatDateTime(date: Date): string {
    return formatShanghaiDateTime(date.getTime());
  }
}
