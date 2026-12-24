import { ApiProperty } from '@nestjs/swagger';
import { IsEnum, IsOptional, IsString } from 'class-validator';
import { SalesPaymentMethod, StaffRole } from '@prisma/client';
import type { HandoverTimeCategory } from '../handover.constants';

export const HandoverModeDto = {
  SELF_MAIN_ACCOUNT: 'self_main_account',
  SUB_ACCOUNT: 'sub_account',
} as const;

export type HandoverModeDto =
  (typeof HandoverModeDto)[keyof typeof HandoverModeDto];

export const HandoverStatusDto = {
  PENDING: 'pending',
  COMPLETED: 'completed',
  CANCELLED: 'cancelled',
} as const;

export type HandoverStatusDto =
  (typeof HandoverStatusDto)[keyof typeof HandoverStatusDto];

export const HandoverRecordDisplayStatusDto = {
  DONE: 'done',
  ACTIVE: 'active',
} as const;

export type HandoverRecordDisplayStatusDto =
  (typeof HandoverRecordDisplayStatusDto)[keyof typeof HandoverRecordDisplayStatusDto];

export const HandoverRecordsPresetDto = {
  TODAY: 'today',
  SEVEN_DAYS: '7d',
  THIRTY_DAYS: '30d',
} as const;

export type HandoverRecordsPresetDto =
  (typeof HandoverRecordsPresetDto)[keyof typeof HandoverRecordsPresetDto];

export class HandoverRevenueSummaryDto {
  @ApiProperty({ example: 128, description: '附加收入' })
  additionalRevenue: number;

  @ApiProperty({ example: 520, description: '空间收入' })
  spaceRevenue: number;

  @ApiProperty({ example: 88, description: '退款金额' })
  refundAmount: number;

  @ApiProperty({ example: 1368, description: '总营业额' })
  totalRevenue: number;

  @ApiProperty({ example: 12, description: '订单数' })
  orderCount: number;

  @ApiProperty({ example: 200, description: '备用金' })
  pettyCache: number;
}

/** 交班支付汇总方式：真实支付方式 + 多资产核销合成方式（储值余额 / 会员卡抵扣） */
export type HandoverPaymentMethodValue =
  | SalesPaymentMethod
  | 'groupon_voucher'
  | 'balance'
  | 'member_card';

export class HandoverPaymentItemDto {
  @ApiProperty({
    description: '支付方式',
    enum: [
      ...Object.values(SalesPaymentMethod),
      'groupon_voucher',
      'balance',
      'member_card',
    ],
    example: SalesPaymentMethod.wechat,
  })
  method: HandoverPaymentMethodValue;

  @ApiProperty({ example: '微信', description: '支付方式中文标签' })
  label: string;

  @ApiProperty({ example: 668, description: '收款金额' })
  amount: number;

  @ApiProperty({
    example: 55,
    description:
      '金额占比（0-100 整数百分比，由 calcRatioPercent precision=0 统一计算）',
  })
  ratio: number;

  @ApiProperty({ example: '#22c55e', description: '展示颜色' })
  color: string;
}

export class HandoverOrderItemDto {
  @ApiProperty({ example: '101', description: '订单项 ID' })
  id: string;

  @ApiProperty({ example: '招牌拿铁', description: '商品名称' })
  productName: string;

  @ApiProperty({ example: 2, description: '销量' })
  quantity: number;

  @ApiProperty({ example: 88, description: '金额' })
  totalRevenue: number;

  @ApiProperty({ example: '微信', description: '支付方式标签' })
  paymentLabel: string;

  @ApiProperty({ example: '#22c55e', description: '支付方式颜色' })
  paymentColor: string;

  @IsString()
  @ApiProperty({ example: '收银员2', description: '本笔销售操作员姓名' })
  operatorName: string;

  @IsOptional()
  @ApiProperty({
    enum: StaffRole,
    example: 'owner',
    description: '操作员角色（owner=老板/manager=店长/staff=收银员）',
    required: false,
    nullable: true,
  })
  operatorRole?: StaffRole | null;

  @ApiProperty({
    example: 1748765400000,
    description: '排序时间戳(ms)，同批次项共享同一值以聚合展示',
  })
  date: number;

  @IsOptional()
  @ApiProperty({
    example: 1748761200000,
    description:
      '业务事件展示时间戳(ms)：开台=SpaceSession.startTime，续费=renewedAt，结账/普通=date。前端显示用此字段。',
    required: false,
  })
  displayDate?: number;

  @ApiProperty({
    example: 18,
    description: '当前库存',
    required: false,
    nullable: true,
  })
  currentStock?: number | null;

  @ApiProperty({
    example: '杯',
    description: '库存单位',
    required: false,
    nullable: true,
  })
  stockUnit?: string | null;

  @IsOptional()
  @IsEnum(['session_start', 'session_end'])
  @ApiProperty({
    enum: ['session_start', 'session_end'],
    example: 'session_start',
    description:
      '时间分类：session_start=开台（预付款/台位费），session_end=结账（客人应付/退款），null=普通项目',
    required: false,
    nullable: true,
  })
  timeCategory?: HandoverTimeCategory | null;

  @IsOptional()
  @ApiProperty({
    example: 'DY202607100001',
    description: '团购券码；未使用团购券时为 null，前端显示为“-”',
    required: false,
    nullable: true,
  })
  grouponCode?: string | null;

  @ApiProperty({
    example: true,
    description: '是否有优惠（扫码点餐订单商品/订单折扣金额任一大于 0）',
  })
  hasDiscount: boolean;

  @IsOptional()
  @ApiProperty({
    example: false,
    description: '商品是否存在规格选项（扫码点餐订单商品带规格时为 true）',
    required: false,
  })
  hasSpec?: boolean;

  @IsOptional()
  @ApiProperty({
    example: true,
    description:
      '是否为退款单对应的下单行（退款单会同时返回下单+退款两行，下单行库存不展示）',
    required: false,
  })
  isRefundedOrder?: boolean;
}
