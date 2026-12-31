import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsOptional, IsString } from 'class-validator';
import {
  CLUB_ORDER_PAYMENT_CHANNEL_VALUES,
  CLUB_ORDER_PAYMENT_CONFIRMATION_SOURCE_VALUES,
  CLUB_ORDER_STATUS_VALUES,
  CLUB_ORDER_TYPE_VALUES,
  type ClubOrderPaymentChannelValue,
  type ClubOrderPaymentConfirmationSourceValue,
  type ClubOrderStatusValue,
  type ClubOrderTypeValue,
} from '../club-order.types';
import { ClubWechatPaymentParamsDto } from './club-order-payment.dto';

/** 订单状态响应基类（服务购买单 / 购卡单 / 充值单共用） */
export class ClubOrderStatusResponseDto {
  @ApiProperty({ example: 'RC202606101230001234', description: '订单 ID' })
  @IsString({ message: 'id 必须是字符串' })
  id: string;

  @ApiProperty({ example: 'RC202606101230001234', description: '订单号' })
  @IsString({ message: 'orderNo 必须是字符串' })
  orderNo: string;

  @ApiProperty({
    enum: CLUB_ORDER_TYPE_VALUES,
    description: '订单类型：recharge=充值单，service=服务购买单',
  })
  @IsIn(CLUB_ORDER_TYPE_VALUES, { message: 'orderType 不合法' })
  orderType: ClubOrderTypeValue;

  @ApiProperty({ example: '会员充值', description: '订单标题' })
  @IsString({ message: 'title 必须是字符串' })
  title: string;

  @ApiProperty({ example: 500, description: '订单应付金额，单位元' })
  amount: number;

  @ApiProperty({
    enum: CLUB_ORDER_PAYMENT_CHANNEL_VALUES,
    description: '支付渠道',
  })
  @IsIn(CLUB_ORDER_PAYMENT_CHANNEL_VALUES, { message: 'paymentChannel 不合法' })
  paymentChannel: ClubOrderPaymentChannelValue;

  @ApiProperty({
    enum: CLUB_ORDER_STATUS_VALUES,
    description: '订单状态',
  })
  @IsIn(CLUB_ORDER_STATUS_VALUES, { message: 'status 不合法' })
  status: ClubOrderStatusValue;

  @ApiProperty({ example: '2026-06-10T12:30:00.000Z', description: '创建时间' })
  @IsString({ message: 'createdAt 必须是字符串' })
  createdAt: string;

  @ApiProperty({
    example: '2026-06-10T12:45:00.000Z',
    description: '订单过期时间',
  })
  @IsString({ message: 'expiresAt 必须是字符串' })
  expiresAt: string;

  @ApiPropertyOptional({
    example: '2026-06-10T12:31:00.000Z',
    description: '支付完成时间',
  })
  @IsOptional()
  @IsString({ message: 'paidAt 必须是字符串' })
  paidAt: string | null;

  @ApiPropertyOptional({
    example: '4200001234202606101234567890',
    description: '支付流水号；收到微信支付回调后返回',
  })
  @IsOptional()
  @IsString({ message: 'paymentTransactionId 必须是字符串' })
  paymentTransactionId: string | null;

  @ApiPropertyOptional({
    example: '2026-06-10T12:31:03.000Z',
    description: '服务端收到支付回调的时间；未收到回调时为空',
  })
  @IsOptional()
  @IsString({ message: 'callbackReceivedAt 必须是字符串' })
  callbackReceivedAt: string | null;

  @ApiPropertyOptional({
    enum: CLUB_ORDER_PAYMENT_CONFIRMATION_SOURCE_VALUES,
    description: '订单被标记为已支付的确认来源',
  })
  @IsOptional()
  @IsIn(CLUB_ORDER_PAYMENT_CONFIRMATION_SOURCE_VALUES, {
    message: 'paymentConfirmationSource 不合法',
  })
  paymentConfirmationSource: ClubOrderPaymentConfirmationSourceValue | null;

  @ApiProperty({
    example: '微信支付回调已确认并完成落账',
    description: '订单当前状态的人类可读说明，便于前端直接展示联调态信息',
  })
  @IsString({ message: 'statusReason 必须是字符串' })
  statusReason: string;
}

/** 价格拆解展示行 */
export class ClubOrderBreakdownItemDto {
  @ApiProperty({ example: 'member-price', description: '行标识' })
  @IsString({ message: '行标识必须是字符串' })
  id: string;

  @ApiProperty({ example: '会员售价', description: '行标签文案' })
  @IsString({ message: '行标签文案必须是字符串' })
  label: string;

  @ApiProperty({ example: '¥619.2', description: '行金额展示文案' })
  @IsString({ message: '行金额展示文案必须是字符串' })
  value: string;

  @ApiProperty({
    example: false,
    description:
      '扣减样式标识（前端据此渲染折扣颜色）；注意划线活动行也可能为 true，禁止据此求和推导金额',
  })
  @IsBoolean({ message: '扣减标识必须是布尔值' })
  isDeduction: boolean;

  @ApiProperty({
    example: false,
    description:
      '是否为划线展示项（true 表示该行仅作对比展示、未实际参与扣减）',
  })
  @IsBoolean({ message: '划线标识必须是布尔值' })
  isStrikethrough: boolean;
}

/** 服务购买单价格预览响应 */
export class ClubServiceOrderPreviewResponseDto {
  @ApiProperty({
    example: 688,
    description:
      '原价小计（(originalPrice ?? price) × 数量），单位元；仅用于展示与计算总节省',
  })
  originalPrice: number;

  @ApiProperty({
    example: 619.2,
    description: '会员售价小计（product.price × 数量，未乘等级折扣率），单位元',
  })
  memberBaselinePrice: number;

  @ApiProperty({
    example: 516,
    description:
      '满减前应付小计（竞争胜出单价 × 数量：等级折后单价与活动折后单价取更低者），单位元',
  })
  afterDiscountPrice: number;

  @ApiProperty({
    example: 50,
    description:
      '订单满减减免金额，单位元（满减活动至多一个，满足门槛减一次、不按数量翻倍）',
  })
  reduceAmount: number;

  @ApiProperty({
    example: 466,
    description:
      '最终价格（满减前应付小计 − 满减减免合计），单位元；不含积分抵扣',
  })
  finalPrice: number;

  @ApiProperty({
    example: 222,
    description: '总节省金额（原价 - 最终价，不含积分抵扣），单位元',
  })
  totalSavingAmount: number;

  @ApiPropertyOptional({
    example: 322,
    description:
      '含积分抵扣的总节省金额（原价 - 积分抵扣后实付），单位元；仅当 usePoints=true 且积分抵扣 > 0 时返回',
  })
  @IsOptional()
  totalSavingWithPoints: number | null;

  @ApiPropertyOptional({
    example: 100,
    description:
      '按入参 usePoints 计算的积分抵扣金额，单位元；未开启或抵扣为 0 时为 0',
  })
  pointsDeductionAmount: number;

  @ApiPropertyOptional({
    example: 100,
    description: '实际消耗的积分数量；0 表示未使用积分',
  })
  pointsUsed: number;

  @ApiPropertyOptional({
    example: 366,
    description:
      '积分抵扣后实付金额（finalPrice − pointsDeductionAmount，最低 0），单位元',
  })
  afterPointsPrice: number;

  @ApiPropertyOptional({
    example: '18',
    description:
      '活动竞争胜出的活动 ID；即使被会员等级折扣覆盖（memberWins）也仍返回该活动 ID，未命中活动时为 null',
  })
  @IsOptional()
  @IsString({ message: 'promotionId 必须是字符串' })
  promotionId: string | null;

  @ApiPropertyOptional({
    example: 'first_order_discount',
    description:
      '活动竞争胜出的类型（discount / discount_day / first_order_discount）；被覆盖时仍返回',
  })
  @IsOptional()
  @IsString({ message: 'promotionType 必须是字符串' })
  promotionType: string | null;

  @ApiPropertyOptional({
    example: 75,
    description:
      '活动竞争胜出的折扣率（0-100 数值）；75 表示 7.5 折，被覆盖时仍返回活动折扣率',
  })
  @IsOptional()
  discountRate: number | null;

  @ApiPropertyOptional({
    example: '首单 7.5 折',
    description:
      '活动竞争胜出的标签；被会员等级折扣覆盖时仍返回（活动是否实际生效以 breakdown 划线为准）',
  })
  @IsOptional()
  @IsString({ message: 'promotionTag 必须是字符串' })
  promotionTag: string | null;

  @ApiProperty({
    example: 1,
    description:
      '购买数量；原价/会员售价/满减前小计已乘此数量（满减与积分抵扣为整单口径，不按倍数放大）',
  })
  quantity: number;

  @ApiProperty({
    example: true,
    description:
      '当前余额是否足够支付本次订单（余额 >= 积分抵扣后实付）；由后端判断，前端仅展示',
  })
  balanceEnough: boolean;

  @ApiPropertyOptional({
    example: '当前余额 ¥0.00，本次需支付 ¥335.50，请先充值',
    description:
      '余额不足时的完整提示文案（含金额，后端拼装）；余额足够时返回 null，前端直接展示不做计算',
  })
  @IsOptional()
  insufficientBalanceMessage: string | null;

  @ApiProperty({
    type: [ClubOrderBreakdownItemDto],
    description: '价格拆解展示行；前端直接渲染，禁止再做金额/折扣推导',
  })
  breakdownItems: ClubOrderBreakdownItemDto[];
}

/** 服务购买单响应（建单/支付状态查询；建单与预览一致做等级折扣与活动折扣取低竞争） */
export class ClubServiceOrderResponseDto extends ClubOrderStatusResponseDto {
  @ApiProperty({ example: '18', description: '服务商品 ID' })
  @IsString({ message: 'productId 必须是字符串' })
  productId: string;

  @ApiProperty({ example: '黄金焕肤疗程', description: '服务商品名称' })
  @IsString({ message: 'productName 必须是字符串' })
  productName: string;

  @ApiProperty({
    example: 688,
    description: '单件服务原价快照（originalPrice ?? price，未乘数量），单位元',
  })
  originalAmount: number;

  @ApiProperty({
    example: 189,
    description:
      '元数据优惠金额（(会员售价 − 胜出单价) × 数量 + 整单满减），单位元；不含积分抵扣与原价价差，不等于「原价 − 实付」',
  })
  discountAmount: number;

  @ApiPropertyOptional({
    example: '18',
    description:
      '活动竞争胜出的活动 ID（建单只做活动竞争）；未命中活动时为 null',
  })
  @IsOptional()
  @IsString({ message: 'promotionId 必须是字符串' })
  promotionId: string | null;

  @ApiPropertyOptional({
    example: 'first_order_discount',
    description: '活动竞争胜出的类型；未命中活动时为 null',
  })
  @IsOptional()
  @IsString({ message: 'promotionType 必须是字符串' })
  promotionType: string | null;

  @ApiPropertyOptional({
    example: 75,
    description:
      '活动竞争胜出的折扣率（0-100 数值）；75 表示 7.5 折，未命中活动时为 null',
  })
  @IsOptional()
  discountRate: number | null;

  @ApiPropertyOptional({
    example: '首单 7.5 折',
    description: '活动竞争胜出的标签；未命中活动时为 null',
  })
  @IsOptional()
  @IsString({ message: 'promotionTag 必须是字符串' })
  promotionTag: string | null;

  @ApiPropertyOptional({
    example: 'https://cdn.example.com/products/18.png',
    description: '服务封面图',
  })
  @IsOptional()
  @IsString({ message: 'coverImage 必须是字符串' })
  coverImage?: string;

  @ApiPropertyOptional({
    type: ClubWechatPaymentParamsDto,
    description: '发起微信支付所需参数；未传 openid 时为 null',
  })
  @IsOptional()
  paymentParams: ClubWechatPaymentParamsDto | null;

  @ApiPropertyOptional({
    example: true,
    description:
      '是否为幂等复用：true 表示命中已创建的同键订单，本次没有新建订单、也没有新的支付参数，前端不应再次调起收银台',
  })
  @IsOptional()
  @IsBoolean({ message: 'reused 必须是布尔值' })
  reused?: boolean;
}
