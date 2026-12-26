import { ApiProperty } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, Matches, Min } from 'class-validator';

export const MEMBERSHIP_SETTING_PLAN_IDS = [
  'monthly',
  'quarterly',
  'yearly',
  'lifetime',
] as const;

export type MembershipSettingPlanId =
  (typeof MEMBERSHIP_SETTING_PLAN_IDS)[number];

export class UpdateMembershipPriceDto {
  @ApiProperty({
    example: '38',
    description: '套餐价格展示值，单位元（字符串），后端负责 trim 与校验',
  })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString({ message: '套餐价格必须是字符串' })
  @Matches(/^\d+(\.\d{1,2})?$/, {
    message: '套餐价格必须是正数，最多两位小数',
  })
  priceDisplay: string;
}

export class UpdateMonthlyMembershipSettingDto extends UpdateMembershipPriceDto {}

export class UpdateQuarterlyMembershipSettingDto extends UpdateMembershipPriceDto {}

export class UpdateYearlyMembershipSettingDto extends UpdateMembershipPriceDto {}

export class UpdateLifetimeMembershipSettingDto extends UpdateMembershipPriceDto {
  @ApiProperty({
    example: 730,
    description: 'AGES会员有效期天数，单位天',
    required: false,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'AGES会员有效期必须是整数' })
  @Min(1, { message: 'AGES会员有效期必须大于 0' })
  validDays?: number;
}

export class MembershipPlanSettingItemDto {
  @ApiProperty({
    enum: MEMBERSHIP_SETTING_PLAN_IDS,
    description: '套餐标识',
  })
  planId: MembershipSettingPlanId;

  @ApiProperty({
    example: '月度会员',
    description: '套餐名称',
  })
  planName: string;

  @ApiProperty({
    example: 4200,
    description: '套餐价格，单位分（内部字段，保留兼容）',
  })
  price: number;

  @ApiProperty({
    example: '42',
    description: '套餐价格展示值，单位元（字符串），由后端从 price 自动换算',
  })
  priceDisplay: string;

  @ApiProperty({
    example: 30,
    description: '套餐有效天数，非AGES会员时为空',
    nullable: true,
  })
  validDays: number | null;

  @ApiProperty({
    example: 1773556800000,
    description: '最近更新时间戳（ms）',
  })
  updatedAt: number;
}

export class MembershipSettingsResponseDto {
  @ApiProperty({
    type: [MembershipPlanSettingItemDto],
    description: '当前会员套餐配置列表',
  })
  items: MembershipPlanSettingItemDto[];
}
