/**
 * 微信退款结果回调 DTO（v3 真实格式）
 *
 * 报文结构与支付回调一致，只有 event_type 与明文内容不同：
 * {
 *   "id": "...",
 *   "create_time": "...",
 *   "event_type": "REFUND.SUCCESS",
 *   "resource_type": "encrypt-resource",
 *   "summary": "退款成功",
 *   "resource": {
 *     "algorithm": "AEAD_AES_256_GCM",
 *     "ciphertext": "<base64>",
 *     "nonce": "<12字节随机串>",
 *     "associated_data": "refund"
 *   }
 * }
 *
 * 参考：https://pay.weixin.qq.com/docs/merchant/apis/refund/refund-notify.html
 */
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsObject,
  IsOptional,
  IsString,
  ValidateNested,
} from 'class-validator';
import { ClubWechatCallbackResourceDto } from './club-wechat-callback.dto';

/** 退款回调资源体：与支付回调同一套加密规则 */
export class ClubWechatRefundCallbackResourceDto extends ClubWechatCallbackResourceDto {}

// ─── 微信退款结果通知报文 ─────────────────────────────────────────────────────

export class ClubWechatRefundCallbackDto {
  @ApiProperty({
    example: 'EV-20260610123100001',
    description: '微信通知 ID',
  })
  @IsString()
  id: string;

  @ApiProperty({
    example: '2026-06-10T12:31:00+08:00',
    description: '通知创建时间（RFC3339 格式）',
  })
  @IsString()
  create_time: string;

  @ApiProperty({
    example: 'REFUND.SUCCESS',
    description:
      '通知类型：REFUND.SUCCESS（退款成功）/ REFUND.ABNORMAL（退款异常）/ REFUND.CLOSED（退款关闭）',
  })
  @IsString()
  event_type: string;

  @ApiPropertyOptional({
    example: 'encrypt-resource',
    description: '通知数据类型',
  })
  @IsOptional()
  @IsString()
  resource_type?: string;

  @ApiPropertyOptional({ example: '退款成功', description: '通知摘要' })
  @IsOptional()
  @IsString()
  summary?: string;

  @ApiProperty({
    type: ClubWechatRefundCallbackResourceDto,
    description: '加密资源体，需用 APIv3 密钥解密',
  })
  @IsObject()
  @ValidateNested()
  @Type(() => ClubWechatRefundCallbackResourceDto)
  resource: ClubWechatRefundCallbackResourceDto;
}

/** 微信要求尽快应答，业务结果不回传 4xx（否则会被持续重投） */
export class ClubWechatRefundCallbackAckDto {
  @ApiProperty({ example: true, description: '是否已受理' })
  success: boolean;

  @ApiProperty({
    example: 'RFVC202611282037369569CAE',
    description: '商户退款单号',
  })
  refundNo: string;

  @ApiProperty({
    example: 'settled',
    description:
      '处理结果：settled=已落已退款 / released=确认未出款并释放占位 / manual=渠道异常待人工 / skipped=无需处理',
  })
  status: string;
}

// ─── 解密后的退款通知明文 ─────────────────────────────────────────────────────

/** 微信退款单状态：只有 SUCCESS 允许落「已退款」 */
export type WechatRefundNotifyStatus =
  | 'SUCCESS'
  | 'PROCESSING'
  | 'ABNORMAL'
  | 'CLOSED'
  | 'UNKNOWN';

/** 解密后的退款通知字段（只声明本服务用到的部分） */
export interface WechatDecryptedRefundNotify {
  /** 商户号（服务商模式下为子商户号） */
  mchid?: string;
  /** 服务商商户号（服务商模式） */
  sp_mchid?: string;
  /** 子商户号（服务商模式） */
  sub_mchid?: string;
  /** 原支付订单号 */
  out_trade_no?: string;
  /** 微信支付订单号 */
  transaction_id?: string;
  /** 商户退款单号（本地 refund_no） */
  out_refund_no?: string;
  /** 微信退款单号 */
  refund_id?: string;
  /** 退款状态 */
  refund_status?: string;
  /** 退款成功时间 */
  success_time?: string;
  /** 金额信息（分） */
  amount?: {
    total?: number;
    refund?: number;
    payer_total?: number;
    payer_refund?: number;
  };
}
