// 微信退款结果通知：验签 → 解密 → 按退款单号前缀路由 → 落终态 / 释放占位 / 告警
//
// 与「定时补偿」的分工：回调实时，补偿兜底。两者走同一个落库入口
// （团购券 ClubVoucherOrderRefundService.applyRefundNotify / reconcileInterruptedRefund），
// 落库带 refund_no + 可退状态前置条件，重复通知天然幂等。
//
// 多业务路由：本入口只负责验签解密与终态判定，落库按「退款单号前缀」分派给
// RefundNotifyHandlerRegistry 里登记的处理器（如扫码点餐的 SR 前缀）。
// 未命中任何处理器时走团购券默认逻辑，保持既有行为不回归。
// 之所以用注册表而不是直接 import：落库逻辑在 purely-profit，直接依赖会形成
// club → profit 的反向依赖，并与「profit 依赖 club」的分层冲突。
import {
  Injectable,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { AlertService } from '../../shared/alert/alert.service';
import { RefundNotifyHandlerRegistry } from '../../shared/refund-notify/refund-notify-handler.registry';
import { ClubVoucherRefundConvergenceService } from '../voucher-orders/club-voucher-refund-convergence.service';
import { ClubPaymentCallbackSignatureService } from './club-payment-callback-signature.service';
import { ClubWechatCallbackDecryptorService } from './club-wechat-callback-decryptor.service';
import type {
  ClubWechatRefundCallbackAckDto,
  ClubWechatRefundCallbackDto,
  WechatDecryptedRefundNotify,
  WechatRefundNotifyStatus,
} from './dto/club-wechat-refund-callback.dto';
import type { ClubWechatCallbackHeaders } from './club-payments.types';

/** 回调落库入口接受的终态（PROCESSING / UNKNOWN 不在这里处置） */
type NotifyTerminalStatus = 'SUCCESS' | 'ABNORMAL' | 'CLOSED';

@Injectable()
export class ClubVoucherRefundNotifyService {
  private readonly logger = new Logger(ClubVoucherRefundNotifyService.name);

  constructor(
    private readonly signatureService: ClubPaymentCallbackSignatureService,
    private readonly decryptorService: ClubWechatCallbackDecryptorService,
    private readonly refundService: ClubVoucherRefundConvergenceService,
    private readonly alertService: AlertService,
    private readonly handlerRegistry: RefundNotifyHandlerRegistry,
  ) {}

  /**
   * 处理一次退款结果通知。
   *
   * 约定：验签/解密失败抛 401（微信会重投），业务处理失败抛 5xx（也会重投）；
   * 已处理、无需处理、订单不存在都返回 200，避免无意义的无限重投。
   */
  async handle(
    payload: ClubWechatRefundCallbackDto,
    headers: ClubWechatCallbackHeaders,
    rawBody: string,
  ): Promise<ClubWechatRefundCallbackAckDto> {
    this.signatureService.assertWechatCallbackSignature(
      rawBody,
      headers,
      'club',
    );

    const eventStatus = resolveNotifyStatus(payload.event_type);
    if (!eventStatus) {
      this.logger.log(`忽略非退款终态通知: ${payload.event_type}`);
      return { success: true, refundNo: '', status: 'ignored' };
    }

    const decrypted =
      await this.decryptorService.decryptResource<WechatDecryptedRefundNotify>(
        payload.resource,
      );
    const refundNo = decrypted.out_refund_no?.trim();
    if (!refundNo) {
      throw new InternalServerErrorException('微信退款回调缺少 out_refund_no');
    }

    const channelStatus = resolveChannelStatus(
      decrypted.refund_status,
      eventStatus,
      refundNo,
      this.logger,
    );
    if (!isTerminalStatus(channelStatus)) {
      // PROCESSING / UNKNOWN：明文还没给出终态，保持占位，交给补偿任务继续查单
      this.logger.warn(
        `微信退款通知未给出终态，保持占位: refundNo=${refundNo}, event=${payload.event_type}, 明文状态=${String(decrypted.refund_status)}`,
      );
      return { success: true, refundNo, status: 'ignored' };
    }

    // 业务分派：按退款单号前缀找注册的处理器（如扫码点餐 SR），命中即由其落库
    const handler = this.handlerRegistry.resolve(refundNo);
    if (handler) {
      const outcome = await handler.handle({
        refundNo,
        status: channelStatus,
        refundId: decrypted.refund_id,
        outTradeNo: decrypted.out_trade_no,
      });
      this.logger.log(
        `微信退款通知已交由 ${handler.businessName} 处理: refundNo=${refundNo}, ` +
          `event=${payload.event_type}, 渠道状态=${channelStatus}, 结果=${outcome}`,
      );
      return { success: true, refundNo, status: outcome };
    }

    const outcome = await this.refundService.applyRefundNotify({
      refundNo,
      refundStatus: channelStatus,
    });
    this.logger.log(
      `微信退款通知处理完成: refundNo=${refundNo}, event=${payload.event_type}, 渠道状态=${channelStatus}, 结果=${outcome}`,
    );

    if (outcome === 'manual' || outcome === 'manual_closed') {
      const isClosed = channelStatus === 'CLOSED';
      await this.alertService.send({
        level: 'error',
        title: isClosed
          ? '微信退款已关闭且券已过期，需人工处理'
          : '微信退款回调异常，需人工处理',
        content:
          `refundNo=${refundNo} outTradeNo=${decrypted.out_trade_no ?? 'unknown'} ` +
          `金额=${decrypted.amount?.refund ?? 'unknown'} 分 状态=${channelStatus}，` +
          '占位已保留（券仍不可用），请到商户平台核对退款',
        suppressKey: `club-voucher-refund-manual:${refundNo}`,
      });
    }

    return { success: true, refundNo, status: outcome };
  }
}

/** 事件类型 → 终态；非退款终态事件返回 null */
function resolveNotifyStatus(
  eventType: string,
): WechatRefundNotifyStatus | null {
  if (eventType === 'REFUND.SUCCESS') return 'SUCCESS';
  if (eventType === 'REFUND.ABNORMAL') return 'ABNORMAL';
  if (eventType === 'REFUND.CLOSED') return 'CLOSED';
  return null;
}

/**
 * 终态判定：以明文 `refund_status` 为准，避免事件类型与内容不一致时误判。
 * 明文缺失或未识别时回落到事件类型（都是微信自己给的，二者同源）。
 */
function resolveChannelStatus(
  rawStatus: string | undefined,
  eventStatus: WechatRefundNotifyStatus,
  refundNo: string,
  logger: Logger,
): WechatRefundNotifyStatus {
  const normalized = normalizeRefundStatus(rawStatus);
  if (!normalized) return eventStatus;
  if (normalized !== eventStatus) {
    logger.warn(
      `微信退款通知事件类型与明文状态不一致，以明文为准: refundNo=${refundNo}, event=${eventStatus}, 明文=${normalized}`,
    );
  }
  return normalized;
}

function normalizeRefundStatus(
  value: string | undefined,
): WechatRefundNotifyStatus | null {
  if (
    value === 'SUCCESS' ||
    value === 'PROCESSING' ||
    value === 'ABNORMAL' ||
    value === 'CLOSED'
  ) {
    return value;
  }
  return value ? 'UNKNOWN' : null;
}

function isTerminalStatus(
  status: WechatRefundNotifyStatus,
): status is NotifyTerminalStatus {
  return status === 'SUCCESS' || status === 'ABNORMAL' || status === 'CLOSED';
}
