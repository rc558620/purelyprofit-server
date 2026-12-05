// 门店作废会员卡入参：原因必填并限长，requestId 作为幂等键
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { trimString } from '../../../marketing/dto/marketing-product-transforms';
import {
  MEMBER_CARD_VOID_REASON_MAX_LENGTH,
  MEMBER_CARD_VOID_REASON_MIN_LENGTH,
} from '../member-card.constants';

/**
 * 作废语义（务必与退款区分）：
 * 作废只终止卡权益，**不发起也不确认任何退款 / 线下转账**，
 * 不改动关联售卡订单的支付状态、实付金额、支付时间与交易号。
 * 线下补偿由门店按自有流程另行处理，本接口只记录原因与操作审计。
 */
export class VoidMemberCardDto {
  @ApiProperty({
    example: '顾客协商一致，门店已按线下流程另行补偿',
    description:
      '作废原因（必填，写入不可变审计流水）。作废仅终止卡权益，系统不会执行或确认线下转账 / 退款',
  })
  @IsString({ message: '作废原因必须是字符串' })
  @Transform(trimString)
  @MinLength(MEMBER_CARD_VOID_REASON_MIN_LENGTH, {
    message: `作废原因至少 ${MEMBER_CARD_VOID_REASON_MIN_LENGTH} 个字符`,
  })
  @MaxLength(MEMBER_CARD_VOID_REASON_MAX_LENGTH, {
    message: `作废原因最长 ${MEMBER_CARD_VOID_REASON_MAX_LENGTH} 个字符`,
  })
  reason: string;

  @ApiPropertyOptional({
    example: 'b2f1c0de-8a4e-4a1e-9f5c-3d2a1b0c9e8f',
    description:
      '作废幂等键（客户端生成）：写成功但响应丢失时，重试必须复用同一个键，服务端按幂等返回，' +
      '不会产生第二条作废流水，也不会重复变更状态',
  })
  @IsOptional()
  @IsString({ message: '幂等键必须是字符串' })
  @Transform(trimString)
  @MaxLength(64, { message: '幂等键最长 64 个字符' })
  requestId?: string;
}
