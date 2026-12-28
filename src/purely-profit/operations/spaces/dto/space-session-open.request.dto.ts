import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type, type TransformFnParams } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { CommissionAssignmentDto } from '../../commission/dto/commission-assignment.dto';
import {
  SPACE_BILLING_MODE_VALUES,
  type SpaceBillingModeValue,
} from '../spaces.constants';
import {
  GROUPON_PLATFORM_VALUES,
  SPACE_CUSTOMER_PAYMENT_METHOD_VALUES,
  SPACE_PREPAID_PAYMENT_METHOD_VALUES,
  SPACE_SESSION_CONTACT_PATTERN,
  SPACE_SETTLEMENT_CHANNEL_VALUES,
  type SpaceCustomerPaymentMethodValue,
  type SpacePrepaidPaymentMethodValue,
  type SpaceSettlementChannelValue,
} from './space-session.constants';

/** 空间套餐服务人员分配：按履约行（券单冻结行 ID）+ 技师 + 次数 */
export class SpacePackageServiceAssignmentDto {
  @ApiProperty({
    example: 101,
    description:
      '券单冻结套餐服务行 ID（读券返回 spacePackage.lines[].lineId）',
  })
  @Type(() => Number)
  @IsInt({ message: '套餐服务行 ID 必须是整数' })
  @Min(1, { message: '套餐服务行 ID 必须大于等于 1' })
  lineId: number;

  @ApiProperty({ example: 8, description: '本店有效技师（员工）ID' })
  @Type(() => Number)
  @IsInt({ message: '技师 ID 必须是整数' })
  @Min(1, { message: '技师 ID 必须大于等于 1' })
  technicianId: number;

  @ApiProperty({ example: 1, description: '该技师承担的次数（正整数）' })
  @Type(() => Number)
  @IsInt({ message: '服务次数必须是整数' })
  @Min(1, { message: '服务次数必须大于等于 1' })
  @Max(999, { message: '服务次数不能超过 999' })
  times: number;
}

export class OpenSpaceSessionDto {
  @ApiPropertyOptional({ example: 1, description: '空间 ID（兼容根路径开台）' })
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: '空间 ID 必须是整数' })
  @Min(1, { message: '空间 ID 必须大于等于 1' })
  spaceId?: number;

  @ApiPropertyOptional({ example: '张先生', description: '顾客姓名' })
  @IsOptional()
  @IsString({ message: '顾客姓名必须是字符串' })
  @MaxLength(100, { message: '顾客姓名最长 100 个字符' })
  guestName?: string;

  @ApiPropertyOptional({ example: '13800138000', description: '顾客电话' })
  @IsOptional()
  @IsString({ message: '顾客电话必须是字符串' })
  @MaxLength(20, { message: '顾客电话最长 20 个字符' })
  @Matches(SPACE_SESSION_CONTACT_PATTERN, {
    message: '顾客电话格式不正确，请输入 6-20 位数字或常见联系电话格式',
  })
  guestPhone?: string;

  @ApiPropertyOptional({ example: 4, description: '顾客人数' })
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: '顾客人数必须是整数' })
  @Min(1, { message: '顾客人数必须大于等于 1' })
  @Max(999, { message: '顾客人数必须小于等于 999' })
  guestCount?: number;

  @ApiPropertyOptional({
    example: 128,
    description:
      '开台识别的营销顾客 ID（GET /marketing/member-cards/identify 返回）；会员卡核销的归属主体',
  })
  @ValidateIf((_, value) => value !== undefined)
  @Type(() => Number)
  @IsInt({ message: '顾客 ID 必须是整数' })
  @Min(1, { message: '顾客 ID 必须大于等于 1' })
  customerId?: number;

  @ApiPropertyOptional({
    example: 36,
    description:
      '本次开台核销的持卡实例 ID；未使用会员卡时不下发。次数卡开台即预扣次数，结账确认扣次，取消释放',
  })
  @ValidateIf((_, value) => value !== undefined)
  @Type(() => Number)
  @IsInt({ message: '会员卡 ID 必须是整数' })
  @Min(1, { message: '会员卡 ID 必须大于等于 1' })
  activeCardId?: number;

  @ApiProperty({
    example: 'items',
    description: '计费模式',
    enum: SPACE_BILLING_MODE_VALUES,
  })
  @IsIn(SPACE_BILLING_MODE_VALUES, { message: '计费模式不合法' })
  billingMode: SpaceBillingModeValue;

  @ApiPropertyOptional({
    example: 68,
    description: '计时单价/倒计时台位费（元）',
  })
  @IsOptional()
  @Type(() => Number)
  @IsNumber({}, { message: '计时单价必须是数字' })
  @Min(0.01, { message: '计时单价必须大于 0' })
  hourlyRate?: number;

  @ApiPropertyOptional({ example: 60, description: '倒计时总时长（分钟）' })
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: '倒计时时长必须是整数' })
  @Min(1, { message: '倒计时时长必须大于 0' })
  countdownMinutes?: number;

  @ApiPropertyOptional({ example: true, description: '倒计时到期是否自动结账' })
  @IsOptional()
  @IsBoolean({ message: '自动结账标记必须是布尔值' })
  autoCheckout?: boolean;

  @ApiPropertyOptional({
    example: '12',
    description: '从预约转开台时关联的预约 ID',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: '预约 ID 必须是整数' })
  @Min(1, { message: '预约 ID 必须大于等于 1' })
  reservationId?: number;

  @ApiPropertyOptional({
    example: 'cash',
    description: '预付支付方式（自动结账时）',
    enum: SPACE_PREPAID_PAYMENT_METHOD_VALUES,
  })
  @IsOptional()
  @IsIn(SPACE_PREPAID_PAYMENT_METHOD_VALUES, {
    message: '预付支付方式不合法',
  })
  prepaidPaymentMethod?: SpacePrepaidPaymentMethodValue;

  @ApiPropertyOptional({
    example: 'groupon_voucher',
    description: '预付顾客支付方式',
    enum: SPACE_CUSTOMER_PAYMENT_METHOD_VALUES,
  })
  @IsOptional()
  @IsIn(SPACE_CUSTOMER_PAYMENT_METHOD_VALUES, {
    message: '预付顾客支付方式不合法',
  })
  prepaidCustomerPaymentMethod?: SpaceCustomerPaymentMethodValue;

  @ApiPropertyOptional({
    example: 'meituan_groupon',
    description: '预付结算渠道',
    enum: SPACE_SETTLEMENT_CHANNEL_VALUES,
  })
  @IsOptional()
  @IsIn(SPACE_SETTLEMENT_CHANNEL_VALUES, { message: '预付结算渠道不合法' })
  prepaidSettlementChannel?: SpaceSettlementChannelValue;

  @ApiPropertyOptional({ example: 'MT123456', description: '预付团购券码' })
  @IsOptional()
  @IsString({ message: '预付团购券码必须是字符串' })
  @MaxLength(50, { message: '预付团购券码最长 50 个字符' })
  prepaidGrouponCode?: string;

  @ApiPropertyOptional({
    example: 'meituan',
    description: '预付团购平台',
    enum: GROUPON_PLATFORM_VALUES,
  })
  @IsOptional()
  @IsIn(GROUPON_PLATFORM_VALUES, { message: '预付团购平台不合法' })
  prepaidGrouponPlatform?: string;

  @ApiPropertyOptional({ example: 'MT123456', description: '预付券码' })
  @IsOptional()
  @IsString({ message: '预付券码必须是字符串' })
  @MaxLength(50, { message: '预付券码最长 50 个字符' })
  prepaidVoucherCode?: string;

  @ApiPropertyOptional({
    example: 'meituan',
    description: '预付券所属平台',
    enum: GROUPON_PLATFORM_VALUES,
  })
  @IsOptional()
  @IsIn(GROUPON_PLATFORM_VALUES, { message: '预付券所属平台不合法' })
  prepaidVoucherPlatform?: string;

  @ApiPropertyOptional({ example: '美团团购券', description: '预付备注' })
  @IsOptional()
  @IsString({ message: '预付备注必须是字符串' })
  @MaxLength(200, { message: '预付备注最长 200 个字符' })
  prepaidNote?: string;

  @ApiPropertyOptional({ example: 88, description: '预付金额（元）' })
  @IsOptional()
  @Type(() => Number)
  @IsNumber({}, { message: '预付金额必须是数字' })
  @Min(0.01, { message: '预付金额必须大于 0' })
  @Max(100000, { message: '预付金额不能超过 ¥100,000' })
  prepaidAmount?: number;

  @ApiPropertyOptional({ example: 88, description: '预付券面金额（元）' })
  @IsOptional()
  @Type(() => Number)
  @IsNumber({}, { message: '预付券面金额必须是数字' })
  @Min(0.01, { message: '预付券面金额必须大于 0' })
  @Max(100000, { message: '预付券面金额不能超过 ¥100,000' })
  prepaidVoucherFaceAmount?: number;

  @ApiPropertyOptional({
    type: [CommissionAssignmentDto],
    description:
      '服务人员提成分配（仅非餐饮门店；commission 缺省时后端按配置解析）',
  })
  @IsOptional()
  @IsArray({ message: '提成分配必须是数组' })
  @ValidateNested({ each: true })
  @Type(() => CommissionAssignmentDto)
  commissionAssignments?: CommissionAssignmentDto[];

  @ApiPropertyOptional({
    example: 123,
    description:
      '空间套餐券单 ID（读券返回 voucherOrderId）；普通券/手工券不下发。与券码同时提供时必须一致',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: '券单 ID 必须是整数' })
  @Min(1, { message: '券单 ID 必须大于等于 1' })
  voucherOrderId?: number;

  @ApiPropertyOptional({
    example: 'spq1_0123456789abcdef0123456789abcdef',
    description:
      '空间套餐开台凭证（读券按券单版本 + 目标空间返回）；后端重新校验，缺失或失效必须重新读取券码',
  })
  @IsOptional()
  @IsString({ message: '开台凭证必须是字符串' })
  @MaxLength(128, { message: '开台凭证最长 128 个字符' })
  openQuoteVersion?: string;

  @ApiPropertyOptional({
    example: 'open-7-1766200000000-abc',
    description:
      '开台请求幂等键（空间套餐必填）：同键同参回放原结果，同键异参拒绝；断网/超时重试必须复用同一键',
  })
  @IsOptional()
  @IsString({ message: '幂等键必须是字符串' })
  @MaxLength(128, { message: '幂等键最长 128 个字符' })
  idempotencyKey?: string;

  @ApiPropertyOptional({
    type: [SpacePackageServiceAssignmentDto],
    description:
      '空间套餐服务项目人员分配；仅可分配到券单冻结的服务行，合计次数不得超过实际购买次数',
  })
  @IsOptional()
  @IsArray({ message: '套餐服务人员分配必须是数组' })
  @ValidateNested({ each: true })
  @Type(() => SpacePackageServiceAssignmentDto)
  packageServiceAssignments?: SpacePackageServiceAssignmentDto[];

  @ApiPropertyOptional({
    example: true,
    description:
      '人工确认开台计费配置：历史普通券缺少计费快照且关联商品已转为空间套餐时，必须由收银员核对并确认计费方式后传 true',
  })
  /**
   * 全局 ValidationPipe 开启了 enableImplicitConversion，class-transformer 会先按
   * Boolean 反射类型把字符串 "false" 转成 true（Boolean('false') === true），
   * 导致 @IsBoolean 校验的是转换后的 true、绕过人工确认。从原始入参 obj 回读该字段，
   * 只接受真正的布尔值（字符串 "false"/"true"、null 均校验失败）。
   */
  @Transform(
    ({ obj }: TransformFnParams) =>
      (obj as Record<string, unknown>).billingConfigConfirmed,
    { toClassOnly: true },
  )
  @ValidateIf((_: unknown, value: unknown) => value !== undefined)
  @IsBoolean({ message: '计费配置确认标记必须是布尔值' })
  billingConfigConfirmed?: boolean;
}
