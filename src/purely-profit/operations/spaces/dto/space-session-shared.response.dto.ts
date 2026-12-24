import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { LivePreviewResponseDto } from './space-session-preview.response.dto';
import { Type } from 'class-transformer';
import { IsArray, ValidateNested } from 'class-validator';
import {
  SALES_PAYMENT_METHOD_VALUES,
  type SalesPaymentMethodValue,
} from '../../sales-record/sales-record.types';
import {
  SPACE_BILLING_MODE_VALUES,
  SPACE_SESSION_STATUS_VALUES,
  type SpaceBillingModeValue,
  type SpaceSessionStatusValue,
} from '../spaces.constants';
import {
  SPACE_CUSTOMER_PAYMENT_METHOD_VALUES,
  SPACE_SETTLEMENT_CHANNEL_VALUES,
  SPACE_SETTLEMENT_STATUS_VALUES,
  SPACE_TIME_FEE_MODE_VALUES,
  type SpaceCustomerPaymentMethodValue,
  type SpaceSettlementChannelValue,
  type SpaceSettlementStatusValue,
  type SpaceTimeFeeModeValue,
} from './space-session.constants';

export class SpaceSessionItemResponseDto {
  @ApiProperty({ example: 'SYS_TIME_BILLING', description: '商品 ID' })
  productId: string;

  @ApiProperty({ example: '台位费（固定）', description: '商品名称' })
  productName: string;

  @ApiProperty({ example: '场地费', description: '商品分类' })
  categoryName: string;

  @ApiProperty({ example: 68, description: '销售单价（元）' })
  salePrice: number;

  @ApiProperty({ example: 68, description: '单件利润（元）' })
  profit: number;

  @ApiProperty({ example: 1, description: '数量' })
  quantity: number;

  @ApiProperty({
    example: 68,
    description: '行合计金额 = salePrice × quantity（元）',
  })
  lineTotal: number;

  @ApiPropertyOptional({
    example: 'member_self_order',
    description:
      '行来源：member_self_order=会员自助下单（已在线支付）/ 空=员工手工追加',
  })
  // mapper 输出 row.sourceType ?? null，类型需与实际返回一致
  sourceType?: string | null;

  @ApiPropertyOptional({
    example: 'balance',
    description:
      '行来源支付渠道：balance=储值余额 / wechat=微信支付（仅自助下单行有值）',
  })
  sourceChannel?: string | null;

  @ApiPropertyOptional({
    example: 'SF123456',
    description: '行来源订单号（仅自助下单行有值）',
  })
  sourceOrderNo?: string | null;

  @ApiPropertyOptional({
    example: 12345,
    description: '行来源订单明细 ID（仅自助下单行有值）',
  })
  sourceOrderItemId?: number | null;

  @ApiPropertyOptional({
    example: '9f2b...（sha256）',
    description: '规格签名（选项 ID 升序 sha256）；无规格时不下发',
  })
  specSignature?: string | null;

  @ApiPropertyOptional({
    type: [String],
    example: ['大杯', '热'],
    description:
      '规格名；无规格时不下发。注意 productName 已含规格后缀（如「可乐（大杯）」），前端不要重复拼接',
  })
  specNames?: string[] | null;

  @ApiPropertyOptional({
    example: 1715695200000,
    description: '行创建时间戳（毫秒）：明细 / 结账展示「下单时间」',
  })
  createdAt?: number;
}

export class SpaceSessionRenewRecordResponseDto {
  @ApiProperty({ example: '1', description: '续费记录 ID' })
  id: string;

  @ApiProperty({ example: 30, description: '续费金额（元）' })
  amount: number;

  @ApiProperty({ example: 26, description: '换算追加分钟数' })
  addedMinutes: number;

  @ApiProperty({
    example: 'wechat',
    description: '支付方式',
    enum: SALES_PAYMENT_METHOD_VALUES,
  })
  paymentMethod: SalesPaymentMethodValue;

  @ApiPropertyOptional({ example: 'MT123456', description: '团购券码' })
  grouponCode?: string;

  @ApiPropertyOptional({ example: '美团', description: '团购平台' })
  grouponPlatform?: string;

  @ApiPropertyOptional({ example: 100, description: '券面金额（元）' })
  voucherFaceAmount?: number;

  @ApiPropertyOptional({ example: '补差价', description: '备注' })
  note?: string;

  @ApiProperty({ example: 1715695200000, description: '续费时间戳（毫秒）' })
  renewedAt: number;
}

export class SpaceSessionPackageServiceAssignmentResponseDto {
  @ApiProperty({ example: 8, description: '服务人员（技师）ID' })
  technicianId: number;

  @ApiProperty({ example: '王强', description: '服务人员姓名快照' })
  technicianName: string;

  @ApiProperty({ example: 1, description: '该技师承担的次数' })
  times: number;
}

export class SpaceSessionPackageItemResponseDto {
  @ApiProperty({ example: '1', description: '会话履约行 ID' })
  id: string;

  @ApiProperty({ example: 101, description: '券单冻结行 ID（稳定追溯）' })
  voucherOrderSpaceLineId: number;

  @ApiProperty({ example: 'service', description: '行类型：goods / service' })
  kind: 'goods' | 'service';

  @ApiPropertyOptional({ example: '12', description: '实物商品 ID' })
  productId?: string;

  @ApiProperty({ example: '推拿', description: '商品或服务名称快照' })
  productName: string;

  @ApiPropertyOptional({ example: '次', description: '单位快照' })
  unit?: string;

  @ApiPropertyOptional({
    description:
      '冻结规格快照 [{ specOptionId, groupName?, name, extraPriceFen, sortOrder }]',
  })
  specs?: Array<{
    specOptionId: string;
    groupName?: string;
    name: string;
    extraPriceFen: number;
    sortOrder: number;
  }>;

  @ApiPropertyOptional({ description: '规格名称列表' })
  specNames?: string[];

  @ApiProperty({ example: 2, description: '展开总量 = 每份数量 × 购买份数' })
  totalQuantity: number;

  @ApiProperty({ example: 3000, description: '单位参考原价（分，仅展示）' })
  unitPriceFen: number;

  @ApiProperty({ example: 6000, description: '行参考原价（分）= 单价 × 总量' })
  lineAmountFen: number;

  @ApiPropertyOptional({
    example: 30,
    description: '单次服务参考分钟（服务行）',
  })
  serviceMinutes?: number;

  @ApiPropertyOptional({ example: 3, description: '关联提成服务 ID（可选）' })
  commissionServiceId?: number;

  @ApiPropertyOptional({
    example: '推拿',
    description: '关联提成服务名称（可选）',
  })
  commissionServiceName?: string;

  @ApiPropertyOptional({
    type: [SpaceSessionPackageServiceAssignmentResponseDto],
    description: '服务行人员分配（goods 行不返回）',
  })
  assignments?: SpaceSessionPackageServiceAssignmentResponseDto[];
}

/** 空间套餐会话摘要与履约行（开台响应返回，后续详情/结账读同一落库事实） */
export class SpaceSessionPackageResponseDto {
  @ApiProperty({ example: '123', description: '绑定的券单 ID' })
  voucherOrderId: string;

  @ApiProperty({ example: '欢聚套餐', description: '套餐名称快照' })
  packageName: string;

  @ApiProperty({
    example: 'waived',
    description: '锁定空间规则',
  })
  spacePolicy: 'no_fee' | 'waived' | 'included_minutes' | 'separately_timed';

  @ApiProperty({ example: '本次免空间费', description: '空间规则中文标签' })
  spacePolicyLabel: string;

  @ApiProperty({
    example: '本次开台至结账免空间费',
    description: '空间费用说明',
  })
  feeDescription: string;

  @ApiPropertyOptional({ example: 180, description: '含时规则包含分钟数' })
  includedMinutes?: number;

  @ApiPropertyOptional({
    example: 6000,
    description: '超时/另计小时费率（分）',
  })
  hourlyRateFen?: number;

  @ApiProperty({
    example: 39800,
    description: '券单真实已付金额（分，只结清套餐）',
  })
  paidAmountFen: number;

  @ApiProperty({
    type: [SpaceSessionPackageItemResponseDto],
    description: '套餐履约行（只读，与可变加购行隔离）',
  })
  items: SpaceSessionPackageItemResponseDto[];
}

export class SpaceSessionCommissionAssignmentResponseDto {
  @ApiProperty({ example: 1, description: '服务人员 ID' })
  technicianId: number;

  @ApiProperty({ example: '王强', description: '服务人员姓名快照' })
  technicianName: string;

  @ApiPropertyOptional({
    type: [Number],
    example: [2],
    description: '每服务累计次数（与 serviceIds 对齐；套餐多次服务聚合时返回）',
  })
  serviceQuantities?: number[];

  @ApiProperty({ example: [1, 2], description: '关联服务 ID 列表' })
  serviceIds: number[];

  @ApiProperty({ example: ['足疗', 'SPA'], description: '服务名称列表' })
  serviceNames: string[];

  // 收银员只有 space:view，没有 commission:view，服务端会裁掉该字段。
  @ApiPropertyOptional({
    example: 120,
    description: '提成金额（元）；调用方无 commission:view 时不返回',
  })
  commission?: number;
}

export class SpaceSessionResponseDto {
  @ApiProperty({ example: '1', description: '会话 ID' })
  id: string;

  @ApiProperty({ example: '1', description: '空间 ID' })
  spaceId: string;

  @ApiProperty({ example: 'A台', description: '空间名称快照' })
  spaceName: string;

  @ApiProperty({ example: '台球台', description: '空间类型快照' })
  spaceType: string;

  @ApiPropertyOptional({ example: '张先生', description: '顾客姓名' })
  guestName?: string;

  @ApiPropertyOptional({ example: '13800138000', description: '顾客电话' })
  guestPhone?: string;

  @ApiPropertyOptional({ example: 4, description: '顾客人数' })
  guestCount?: number;

  @ApiProperty({ example: 1715691600000, description: '开台时间戳（毫秒）' })
  startTime: number;

  @ApiPropertyOptional({
    example: 1715695200000,
    description: '结账时间戳（毫秒）',
  })
  endTime?: number;

  @ApiProperty({
    example: 'timed',
    description: '计费模式',
    enum: SPACE_BILLING_MODE_VALUES,
  })
  billingMode: SpaceBillingModeValue;

  @ApiPropertyOptional({
    example: 68,
    description: '计时单价/倒计时台位费（元）',
  })
  hourlyRate?: number;

  @ApiPropertyOptional({ example: 136, description: '结账后的时间费用（元）' })
  timeCost?: number;

  @ApiPropertyOptional({ example: 60, description: '倒计时总时长（分钟）' })
  countdownMinutes?: number;

  @ApiPropertyOptional({ example: true, description: '倒计时到期是否自动结账' })
  autoCheckout?: boolean;

  @ApiPropertyOptional({
    example: 'cash',
    description: '预付支付方式',
    enum: SALES_PAYMENT_METHOD_VALUES,
  })
  prepaidPaymentMethod?: SalesPaymentMethodValue;

  @ApiPropertyOptional({
    example: 'groupon_voucher',
    description: '预付顾客支付方式',
    enum: SPACE_CUSTOMER_PAYMENT_METHOD_VALUES,
  })
  prepaidCustomerPaymentMethod?: SpaceCustomerPaymentMethodValue;

  @ApiPropertyOptional({
    example: 'meituan_groupon',
    description: '预付结算渠道',
    enum: SPACE_SETTLEMENT_CHANNEL_VALUES,
  })
  prepaidSettlementChannel?: SpaceSettlementChannelValue;

  @ApiPropertyOptional({ example: 'MT123456', description: '预付团购券码' })
  prepaidGrouponCode?: string;

  @ApiPropertyOptional({ example: '美团', description: '预付团购平台' })
  prepaidGrouponPlatform?: string;

  @ApiPropertyOptional({ example: 'MT123456', description: '预付券码' })
  prepaidVoucherCode?: string;

  @ApiPropertyOptional({ example: '美团', description: '预付券所属平台' })
  prepaidVoucherPlatform?: string;

  @ApiPropertyOptional({ example: '美团团购券', description: '预付备注' })
  prepaidNote?: string;

  @ApiPropertyOptional({ example: 88, description: '预付金额（元）' })
  prepaidAmount?: number;

  @ApiPropertyOptional({ example: 88, description: '预付券面金额（元）' })
  prepaidVoucherFaceAmount?: number;

  @ApiPropertyOptional({
    example: 'pending',
    description: '平台结算状态',
    enum: SPACE_SETTLEMENT_STATUS_VALUES,
  })
  settlementStatus?: SpaceSettlementStatusValue;

  @ApiPropertyOptional({ example: 80, description: '平台应收金额（元）' })
  platformReceivable?: number;

  @ApiPropertyOptional({ example: 72, description: '平台已结金额（元）' })
  platformSettledAmount?: number;

  @ApiPropertyOptional({ example: 8, description: '平台手续费（元）' })
  platformFee?: number;

  @ApiPropertyOptional({
    example: 'timed',
    description: '台位费口径：timed=按实际计时，unit_price=按单价',
    enum: SPACE_TIME_FEE_MODE_VALUES,
  })
  timeFeeMode?: SpaceTimeFeeModeValue;

  @ApiProperty({ type: [SpaceSessionItemResponseDto], description: '消费明细' })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => SpaceSessionItemResponseDto)
  items: SpaceSessionItemResponseDto[];

  @ApiProperty({ example: 0, description: '商品费用合计（元）' })
  itemsCost: number;

  @ApiProperty({
    example: 0,
    description:
      '自助下单已支付商品抵扣合计（元），后端结算口径计算，前端只读展示',
  })
  selfOrderDeduction: number;

  @ApiProperty({
    type: [SpaceSessionRenewRecordResponseDto],
    description: '续费记录',
  })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => SpaceSessionRenewRecordResponseDto)
  renewRecords: SpaceSessionRenewRecordResponseDto[];

  @ApiPropertyOptional({
    type: SpaceSessionPackageResponseDto,
    description: '空间套餐锁定摘要与履约行（套餐会话才返回）',
  })
  package?: SpaceSessionPackageResponseDto;

  @ApiPropertyOptional({
    example: 'space_fixed',
    description: '套餐类型（套餐会话为 space_fixed）',
  })
  packageKind?: 'space_fixed';

  @ApiPropertyOptional({ example: '123', description: '绑定的空间套餐券单 ID' })
  voucherOrderId?: string;

  @ApiPropertyOptional({
    type: [SpaceSessionCommissionAssignmentResponseDto],
    description: '服务人员提成分配（仅非餐饮门店会话）',
  })
  commissionAssignments?: SpaceSessionCommissionAssignmentResponseDto[];

  @ApiPropertyOptional({
    type: () => LivePreviewResponseDto,
    description:
      '活跃套餐会话实时金额预览（首屏/重连快照内嵌；仅本店 active 套餐会话下发）',
  })
  livePreview?: LivePreviewResponseDto;

  @ApiProperty({
    example: 'active',
    description: '会话状态',
    enum: SPACE_SESSION_STATUS_VALUES,
  })
  status: SpaceSessionStatusValue;

  @ApiPropertyOptional({ example: '123', description: '关联销售订单 ID' })
  orderId?: string;

  @ApiProperty({ example: 1715691600000, description: '创建时间戳（毫秒）' })
  createdAt: number;
}
