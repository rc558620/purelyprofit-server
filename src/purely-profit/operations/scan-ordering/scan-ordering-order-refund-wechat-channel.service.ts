import { Injectable, Logger } from '@nestjs/common';
import { ScanOrderingRefundService } from '../../../purely-club/scan-ordering/scan-ordering-refund.service';
import {
  ClubWechatRefundService,
  type WechatRefundStatus,
} from '../../../purely-club/payments/club-wechat-refund.service';
import type { RefundProviderInfo } from './scan-ordering-refund.types';

/**
 * 退款受理后的补查次数与间隔（对齐团购券退款口径）。
 *
 * 微信 v3 常先回 PROCESSING、1~3 秒后才 SUCCESS；不补查就得等回调或 60s 收敛，
 * 商家会看到一张不必要的「退款中」卡片。
 */
const REFUND_PROCESSING_POLL_ATTEMPTS = 3;
const REFUND_PROCESSING_POLL_DELAY_MS = 1_000;

/** 微信退款渠道调用结果（受理单号 + 渠道状态）。 */
export interface WechatRefundChannelResult {
  provider?: RefundProviderInfo;
  status?: WechatRefundStatus;
}

/** 发起微信退款请求输入。 */
export interface RequestWechatRefundInput {
  orderId: number;
  storeId: number;
  merchantPaymentNo: string | null;
  refundNo: string;
  amount: number;
  reason: string;
}

/** 退款受理后短轮询输入。 */
export interface PollRefundTerminalInput {
  storeId: number;
  merchantPaymentNo: string | null;
  refundNo: string;
  initial: WechatRefundChannelResult;
}

/**
 * 扫码点餐微信退款渠道交互服务。
 *
 * 负责调用微信退款 API 与受理后的短轮询补查；失败原因回写等任务状态
 * 由上层退款服务负责，本服务只关注渠道请求与结果探测。
 */
@Injectable()
export class ScanOrderingOrderRefundWechatChannelService {
  private readonly logger = new Logger(
    ScanOrderingOrderRefundWechatChannelService.name,
  );

  constructor(
    private readonly refundService: ScanOrderingRefundService,
    private readonly wechatRefundService: ClubWechatRefundService,
  ) {}

  /**
   * 调用微信退款 API。
   *
   * 缺失原支付单号时跳过调用（无可退渠道，按已退款口径记账），返回 provider 与
   * 微信侧状态：只有 SUCCESS 才允许落「已退款」，PROCESSING 必须保持退款中。
   * 微信原支付单号（out_trade_no）为支付尝试的商户单号。
   */
  async requestWechatRefund(
    input: RequestWechatRefundInput,
  ): Promise<WechatRefundChannelResult> {
    if (!input.merchantPaymentNo) return {};
    try {
      const { refundId, status } = await this.wechatRefundService.requestRefund(
        {
          storeId: input.storeId,
          orderNo: input.merchantPaymentNo,
          refundNo: input.refundNo,
          totalFen: input.amount,
          refundFen: input.amount,
          reason: input.reason,
        },
      );
      return { provider: { refundNo: input.refundNo, refundId }, status };
    } catch (error: unknown) {
      // 失败原因回写必须按 orderId 定位任务（此前误传 storeId，导致失败原因写不进去）
      await this.refundService.markRefundTaskFailed(
        input.orderId,
        input.refundNo,
        error instanceof Error ? error.message : String(error),
      );
      throw error;
    }
  }

  /**
   * 退款受理后的短轮询（对齐团购券退款口径）。
   *
   * 微信 v3 退款接口经常先返回 PROCESSING、1~3 秒后才给 SUCCESS。若直接放弃，
   * 商家每次拒单都会看到一张「退款中」卡片，要等回调或 60s 一轮的收敛才变已退款。
   * 这里最多补查 {@link REFUND_PROCESSING_POLL_ATTEMPTS} 次：商户操作本来就是
   * 点击后等待结果的交互，多等 2~3 秒换「立刻看到已退款」是值得的。
   *
   * 补查异常不改变结论：保持 PROCESSING 交给收敛任务，绝不用一次查单失败
   * 就判定成功/失败（资金链路不能猜）。
   */
  async pollRefundTerminal(
    input: PollRefundTerminalInput,
  ): Promise<WechatRefundChannelResult> {
    let current = input.initial;
    // 没有原支付单号（跳过真实退款）或已出终态时无需补查
    const accepted = current.provider;
    if (!accepted || current.status !== 'PROCESSING') return current;
    const merchantPaymentNo = input.merchantPaymentNo;
    if (!merchantPaymentNo) return current;

    for (
      let attempt = 0;
      attempt < REFUND_PROCESSING_POLL_ATTEMPTS &&
      current.status === 'PROCESSING';
      attempt += 1
    ) {
      await this.waitPollInterval();
      const queried = await this.queryProcessingRefund(
        input,
        accepted,
        merchantPaymentNo,
      );
      if (!queried) return current;
      current = queried;
    }
    return current;
  }

  /** 补查一次渠道状态；异常时返回 null 表示保持当前状态等待收敛。 */
  private async queryProcessingRefund(
    input: PollRefundTerminalInput,
    accepted: RefundProviderInfo,
    merchantPaymentNo: string,
  ): Promise<WechatRefundChannelResult | null> {
    try {
      const queried = await this.wechatRefundService.queryRefund({
        storeId: input.storeId,
        orderNo: merchantPaymentNo,
        refundNo: input.refundNo,
      });
      return {
        provider: {
          refundNo: input.refundNo,
          // 查单可能回空退款单号，保留首次受理时的单号
          refundId: queried.refundId || accepted.refundId,
        },
        status: queried.status,
      };
    } catch (error: unknown) {
      this.logger.warn(
        `[scan-order-refund] 退款补查失败，保持等待收敛 refundNo=${input.refundNo}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return null;
    }
  }

  /** 等待下一次补查间隔。 */
  private waitPollInterval(): Promise<void> {
    return new Promise<void>((resolve) => {
      setTimeout(resolve, REFUND_PROCESSING_POLL_DELAY_MS);
    });
  }
}
