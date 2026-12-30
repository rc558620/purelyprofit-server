/**
 * 自助点单订单「微信侧主动核对 + 补落账」。
 *
 * 同一自助订单在重试支付时可能有多条微信 out_trade_no（商户支付单号 = merchantPaymentNo）。
 * 顾客可能在旧单号上已扣款、却又点了重试生成最新一条未付记录，因此不能只核对最新一条：
 * 按创建时间倒序核对最近若干条尝试，命中任一微信已支付流水即走统一回调落账。
 */
import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { ClubWechatVerifyService } from '../payments/club-wechat-verify.service';
import { CLUB_CHANNEL_WECHAT_JSAPI } from '../payments/club-payment-channels.constants';
import { ClubSelfOrderingPaymentService } from './club-self-ordering-payment.service';

/** 单次主动核对最多回溯的最近支付尝试条数（防止异常多单拖慢轮询接口） */
const MAX_VERIFY_ATTEMPTS = 5;

@Injectable()
export class ClubSelfOrderingWechatVerifyService {
  private readonly logger = new Logger(
    ClubSelfOrderingWechatVerifyService.name,
  );

  constructor(
    private readonly prisma: PrismaService,
    private readonly clubWechatVerifyService: ClubWechatVerifyService,
    private readonly clubSelfOrderingPaymentService: ClubSelfOrderingPaymentService,
  ) {}

  /**
   * 回微信侧核对自助点单订单，确认任一条微信交易已支付则补落账。
   * 单条查询网络抖动只跳过该条继续核对其它尝试，不阻断已支付交易被找回。
   */
  async verifyAndSettle(userId: number, orderId: number): Promise<boolean> {
    const order = await this.prisma.selfOrder.findFirst({
      where: { id: orderId, clubUserId: userId, deletedAt: null },
      select: { id: true, storeId: true, paymentStatus: true },
    });
    if (!order || order.paymentStatus !== 'unpaid') {
      return false;
    }

    const attempts = await this.prisma.selfOrderPaymentAttempt.findMany({
      where: { orderId: order.id, paymentChannel: CLUB_CHANNEL_WECHAT_JSAPI },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: MAX_VERIFY_ATTEMPTS,
      select: { merchantPaymentNo: true, amountFen: true },
    });
    if (attempts.length === 0) {
      return false;
    }

    for (const attempt of attempts) {
      const settled = await this.verifyOneAttempt(
        order.storeId,
        order.id,
        attempt,
      );
      if (settled) return true;
    }
    return false;
  }

  private async verifyOneAttempt(
    storeId: number,
    orderId: number,
    attempt: { merchantPaymentNo: string; amountFen: number },
  ): Promise<boolean> {
    try {
      const verified = await this.clubWechatVerifyService.confirmPaidOnWechat({
        scope: 'self-ordering',
        storeId,
        outTradeNo: attempt.merchantPaymentNo,
        expectedAmountFen: attempt.amountFen,
      });
      if (!verified) return false;

      await this.clubSelfOrderingPaymentService.confirmOrderPaidByCallback(
        attempt.merchantPaymentNo,
        { ...verified, callbackReceivedAtMs: Date.now() },
      );
      // 回调正常返回不代表已入房账：库存不足等场景会转「待人工退款」而保持 unpaid，
      // 必须回库确认 paymentStatus=paid 才视为已补落账，避免补偿任务谎报已落账日志。
      const latestOrder = await this.prisma.selfOrder.findFirst({
        where: { id: orderId, deletedAt: null },
        select: { paymentStatus: true },
      });
      if (latestOrder?.paymentStatus !== 'paid') {
        this.logger.warn(
          `自助下单微信已扣款但未入房账（可能已转待人工退款）outTradeNo=${attempt.merchantPaymentNo} paymentStatus=${latestOrder?.paymentStatus ?? 'unknown'}`,
        );
        return false;
      }
      return true;
    } catch (error: unknown) {
      this.logger.warn(
        `自助下单主动核对微信交易失败 outTradeNo=${attempt.merchantPaymentNo} reason=${
          error instanceof Error ? error.message : 'UnknownError'
        }`,
      );
      return false;
    }
  }
}
