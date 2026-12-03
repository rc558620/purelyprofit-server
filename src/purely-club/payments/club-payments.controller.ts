import { Body, Controller, Headers, Post, Req } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { ClubPaymentsService } from './club-payments.service';
import { ClubVoucherRefundNotifyService } from './club-voucher-refund-notify.service';
import {
  ClubWechatPaymentCallbackAckDto,
  ClubWechatPaymentCallbackDto,
} from './dto/club-wechat-callback.dto';
import {
  ClubWechatRefundCallbackAckDto,
  ClubWechatRefundCallbackDto,
} from './dto/club-wechat-refund-callback.dto';

/** Minimal interface for raw body access (Fastify adapter with per-route rawBody) */
interface RawBodyRequest {
  rawBody?: string;
  body?: unknown;
}

@ApiTags('Club / Payments')
@Controller('club/payments')
export class ClubPaymentsController {
  constructor(
    private readonly clubPaymentsService: ClubPaymentsService,
    private readonly refundNotifyService: ClubVoucherRefundNotifyService,
  ) {}

  // 同 profit 侧回调：一旦被全局限流（默认 100 次/60s/IP）打成 429，
  // 微信会判定通知失败并按策略重投，极端情况下用户已付款却迟迟不开通会员/不落账。
  // 真正的防伪造由验签承担，这里只兜住异常流量，因此单独放宽窗口。
  @Throttle({ default: { ttl: 60_000, limit: 600 } })
  @Post('wechat/callback')
  @ApiOperation({
    summary: '接收 purely-club 微信支付回调（v3 加密格式）',
    description:
      '微信支付服务器回调入口。服务端校验 Wechatpay-Timestamp / Wechatpay-Nonce / Wechatpay-Signature 签名头时效性，' +
      '解密 resource.ciphertext（AEAD_AES_256_GCM），提取交易结果后驱动充值或服务购买落账。',
  })
  @ApiOkResponse({ type: ClubWechatPaymentCallbackAckDto })
  handleWechatCallback(
    @Body() payload: ClubWechatPaymentCallbackDto,
    @Req() req: RawBodyRequest,
    @Headers('wechatpay-timestamp') timestamp: string | undefined,
    @Headers('wechatpay-nonce') nonce: string | undefined,
    @Headers('wechatpay-signature') signature: string | undefined,
    @Headers('wechatpay-serial') serial: string | undefined,
  ): Promise<ClubWechatPaymentCallbackAckDto> {
    // rawBody 用于签名校验（签名消息串包含原始请求体），由 bootstrap 的
    // preParsing hook 在本路由上按需注入。缺失时必须传空串让验签服务
    // fail-closed 拒绝，不能用 JSON.stringify(payload) 重新序列化冒充原始报文：
    // 那样既与微信签名消息串不一致，又会把「路由漏登记 rawBody」的部署故障
    // 伪装成一次普通的验签失败，排查成本极高。
    const rawBody = req.rawBody ?? '';

    return this.clubPaymentsService.handleWechatCallback(
      payload,
      { timestamp, nonce, signature, serial },
      rawBody,
    );
  }

  // 退款结果通知：与支付回调同一套验签 / 解密规则，因此同样需要放宽限流，
  // 否则 429 会被微信判定为通知失败并持续重投「已退款」事件。
  @Throttle({ default: { ttl: 60_000, limit: 600 } })
  @Post('wechat/refund-callback')
  @ApiOperation({
    summary: '接收纯利宝微信退款结果回调（v3 加密格式）',
    description:
      '微信退款结果通知入口。验签后解密 resource.ciphertext，按退款单号前缀路由：' +
      '团购券（RFVC）落「已退款」并广播；扫码点餐（SR）交由扫码点餐退款处理器落库（实时收口）；' +
      'REFUND.SUCCESS 落终态，REFUND.CLOSED 释放退款占位，REFUND.ABNORMAL 保留占位并告警等待人工处理。',
  })
  @ApiOkResponse({ type: ClubWechatRefundCallbackAckDto })
  handleWechatRefundCallback(
    @Body() payload: ClubWechatRefundCallbackDto,
    @Req() req: RawBodyRequest,
    @Headers('wechatpay-timestamp') timestamp: string | undefined,
    @Headers('wechatpay-nonce') nonce: string | undefined,
    @Headers('wechatpay-signature') signature: string | undefined,
    @Headers('wechatpay-serial') serial: string | undefined,
  ): Promise<ClubWechatRefundCallbackAckDto> {
    // rawBody 由 bootstrap 的 preParsing hook 注入；缺失时传空串让验签 fail-closed
    const rawBody = req.rawBody ?? '';
    return this.refundNotifyService.handle(
      payload,
      { timestamp, nonce, signature, serial },
      rawBody,
    );
  }
}
