// 纯利宝团购券订单：响应 DTO
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString } from 'class-validator';
import { type ClubVoucherOrderStatusValue } from '../club-voucher-orders.types';
import {
  ClubVoucherOrderPackageItemDto,
  ClubVoucherOrderSpacePackageDto,
} from './club-voucher-order-package-snapshot.dto';

export * from './club-voucher-order-package-snapshot.dto';

/** 团购券商品/订单类型：普通券 / 空间套餐 / 餐饮固定套餐 */
export type ClubVoucherPackageKind = 'none' | 'space_fixed' | 'catering_fixed';

/** 优惠拆解展示行（与服务详情页口径一致） */
export interface ClubVoucherOrderBreakdownItem {
  id: string;
  label: string;
  value: string;
  isDeduction: boolean;
  isStrikethrough: boolean;
}

/** 团购券订单价格预计算结果 */
export class ClubVoucherOrderPreviewResponseDto {
  @ApiProperty({
    example: 17850,
    description: '原价小计（分）= (originalPrice ?? price) × 数量',
  })
  originalAmountFen: number;

  @ApiProperty({
    example: 5000,
    description:
      '总优惠金额（分）= 原价小计 − 实付金额（含原价价差、折扣优惠、满减与积分抵扣）',
  })
  discountAmountFen: number;

  @ApiProperty({
    example: 12850,
    description: '实付金额（分）= 满减后金额 − 积分抵扣金额',
  })
  paidAmountFen: number;

  @ApiProperty({ example: 0, description: '积分抵扣金额（分）' })
  pointsDeductFen: number;

  @ApiProperty({ example: 0, description: '实际扣减积分个数' })
  pointsUsed: number;

  @ApiProperty({ example: 2, description: '到店人数（下单时落订单快照）' })
  personCount: number;

  @ApiPropertyOptional({
    example: true,
    description:
      '余额是否足以支付本单（余额 >= paidAmountFen），用于前端展示余额不足提示',
  })
  balanceEnough?: boolean;

  @ApiPropertyOptional({
    example: '当前余额 ¥0.00，本次需支付 ¥128.50，请先充值',
    description:
      '余额不足时的完整提示文案（含金额，后端拼装）；余额足够时为 null，前端直接展示不做计算',
  })
  insufficientBalanceMessage?: string | null;

  @ApiProperty({
    example: 8800,
    description: '会员售价小计（分）= 商品 product.price × 数量',
  })
  memberAmountFen: number;

  @ApiProperty({
    example: 6600,
    description:
      '满减前小计（分）= 竞争胜出单价（等级折后或活动折后取低）× 数量',
  })
  afterDiscountAmountFen: number;

  @ApiProperty({
    example: 800,
    description:
      '整单满减减免金额（分）：满减活动至多一个，满足门槛减一次固定金额',
  })
  reduceFen: number;

  @ApiProperty({
    example: 2200,
    description:
      '活动理论折扣优惠金额（分）= (product.price − 活动折后单价) × 数量；会员等级折扣胜出时不代表实际扣减',
  })
  promotionDiscountFen: number;

  @ApiPropertyOptional({
    example: 'discount',
    description: '活动竞争胜者的类型（即使被会员等级折扣覆盖仍返回）',
  })
  promotionType?: string | null;

  @ApiPropertyOptional({
    example: '折扣',
    description: '活动竞争胜者的标签（即使被会员等级折扣覆盖仍返回）',
  })
  promotionTag?: string | null;

  @ApiPropertyOptional({
    example: 75,
    description: '活动竞争胜者的折扣率（0-100 数值；被覆盖时仍返回活动折扣率）',
  })
  discountRate?: number | null;

  @ApiPropertyOptional({
    example: 0.8,
    description: '会员等级折扣率（0-1 小数）',
  })
  memberDiscountRate?: number | null;

  @ApiProperty({
    type: [Object],
    description: '优惠拆解展示行（前端直接渲染）',
  })
  breakdownItems: ClubVoucherOrderBreakdownItem[];

  @ApiProperty({
    example: 'v1:9f2c0d...',
    description:
      '报价凭证：绑定套餐版本、购买份数、到店人数、积分开关与实付金额，下单时原样回传供服务端校验报价是否变化',
  })
  quoteVersion: string;

  @ApiProperty({
    example: 2,
    description:
      '本次报价对应的套餐模板版本号（非套餐券为 0）；前端据此校验展示的套餐与报价版本一致',
  })
  packageVersion: number;

  @ApiPropertyOptional({
    enum: ['none', 'space_fixed', 'catering_fixed'],
    description: '本次报价商品的套餐类型：普通券 / 空间套餐 / 餐饮固定套餐',
  })
  packageKind?: ClubVoucherPackageKind;
}

/** 微信支付参数（前端 wx.requestPayment 入参） */
export class ClubVoucherWechatPaymentParamsDto {
  @ApiProperty({ description: '时间戳（秒）' })
  timeStamp: string;

  @ApiProperty({ description: '随机字符串' })
  nonceStr: string;

  @ApiProperty({ description: '订单详情扩展字符串（prepay_id=xxx）' })
  package: string;

  @ApiProperty({ description: '签名方式，固定 RSA' })
  signType: string;

  @ApiProperty({ description: '支付签名' })
  paySign: string;
}

/** 团购券订单条目（列表/详情共用基础字段） */
export class ClubVoucherOrderItemDto {
  @ApiProperty({ example: 'VC20260810143000001', description: '业务订单号' })
  orderNo: string;

  @ApiPropertyOptional({ example: 'VC20260810ABCDEF', description: '团购券码' })
  voucherCode?: string;

  @ApiProperty({ example: 'chunlibao', description: '团购平台' })
  platform: string;

  @ApiProperty({ example: '小包套餐', description: '商品名称' })
  productName: string;

  @ApiProperty({
    example: 'space',
    enum: ['space', 'scan_ordering'],
    description:
      '券用途：space=空间/非餐饮团购券，scan_ordering=餐饮固定套餐券',
  })
  @IsString()
  usage: 'space' | 'scan_ordering';

  @ApiProperty({
    enum: ['none', 'space_fixed', 'catering_fixed'],
    description: '券类型：普通券 / 空间套餐 / 餐饮固定套餐',
  })
  packageKind: ClubVoucherPackageKind;

  @ApiProperty({ example: 1, description: '购买数量' })
  quantity: number;

  @ApiProperty({ example: 2, description: '到店人数' })
  personCount?: number;

  @ApiProperty({
    example: 17850,
    description:
      '原价小计（分）= (originalPrice ?? price) × 数量（下单时快照）',
  })
  originalAmountFen: number;

  @ApiProperty({
    example: 5000,
    description:
      '优惠金额（分）；新订单为原价小计 − 实付金额（含积分抵扣），历史订单可能为旧口径快照',
  })
  discountAmountFen: number;

  @ApiProperty({ example: 12850, description: '实付金额（分）' })
  paidAmountFen: number;

  @ApiProperty({ example: 'pending', description: '订单状态' })
  status: ClubVoucherOrderStatusValue;

  @ApiProperty({ example: '待使用', description: '状态展示文案' })
  statusLabel: string;

  @ApiProperty({ example: '测试门店', description: '下单门店名称' })
  storeName: string;

  @ApiPropertyOptional({
    example: 'https://cdn.xxx/1.jpg',
    description: '商品图片 URL',
  })
  image?: string;

  @ApiPropertyOptional({
    example: '2026-07-15',
    description: '有效期至（日期）',
  })
  expireDate?: string;

  @ApiProperty({ example: '2026-08-10 14:30', description: '下单时间' })
  createdAtLabel: string;

  /** 退款处理中：退款已发起但渠道未回终态（此时券不可核销） */
  @ApiProperty({ example: false, description: '退款处理中（渠道未回终态）' })
  refunding: boolean;
}

/** 团购券订单详情 */
export class ClubVoucherOrderDetailDto extends ClubVoucherOrderItemDto {
  @ApiPropertyOptional({ description: '用户端立即核销时间' })
  verifyAt?: string;

  @ApiPropertyOptional({ description: '开台核销时间（used-已开台）' })
  usedAt?: string;

  @ApiPropertyOptional({ description: '核销门店名称' })
  usedStoreName?: string;

  @ApiPropertyOptional({ description: '退款时间' })
  refundAt?: string;

  @ApiPropertyOptional({ description: '退款金额（分）' })
  refundAmountFen?: number;

  @ApiPropertyOptional({
    example: 500,
    description: '实际扣减积分个数（退款时原路返还）',
  })
  pointsUsed?: number;

  @ApiPropertyOptional({
    example: 2,
    description: '购券时引用的套餐模板版本号',
  })
  packageVersion?: number;

  @ApiPropertyOptional({ example: '双人套餐', description: '套餐名称快照' })
  @IsOptional()
  @IsString()
  packageName?: string;

  @ApiPropertyOptional({ description: '套餐权益说明快照' })
  rightsDescription?: string;

  @ApiPropertyOptional({ example: 7, description: '购券时冻结的有效期天数' })
  validDaysSnapshot?: number;

  @ApiPropertyOptional({
    example: 12800,
    description: '每份套餐菜品原价合计快照（分，按当前购券冻结明细汇总）',
  })
  packageOriginalAmountFen?: number;

  @ApiPropertyOptional({
    type: [ClubVoucherOrderPackageItemDto],
    description: '购券时冻结的套餐明细快照（餐饮固定套餐返回）',
  })
  packageItems?: ClubVoucherOrderPackageItemDto[];

  @ApiPropertyOptional({
    type: ClubVoucherOrderSpacePackageDto,
    description:
      '购券时冻结的空间套餐快照（空间套餐返回，含空间规则/明细/适用类型）',
  })
  spacePackage?: ClubVoucherOrderSpacePackageDto;

  @ApiPropertyOptional({
    example: 18,
    description: '绑定的扫码点餐单 ID',
  })
  usedScanOrderId?: number;

  @ApiPropertyOptional({
    example: 12,
    description: '绑定的空间开台会话 ID（绑定后券不可再次核销或退款）',
  })
  usedSessionId?: number;

  @ApiPropertyOptional({
    example: 'SO20261215143000001',
    description: '绑定的扫码点餐单号（餐饮券核销后返回）',
  })
  usedScanOrderNo?: string;

  @ApiPropertyOptional({ description: '核销经办员工姓名快照' })
  usedByStaffName?: string;

  @ApiProperty({ example: '微信支付', description: '支付方式文案' })
  paymentMethodLabel: string;

  @ApiProperty({ description: '订单编号（复制用）' })
  orderId: string;

  @ApiProperty({ description: '下单时间文案' })
  orderTimeLabel: string;

  @ApiPropertyOptional({
    example: '不要辣，多加一份餐具',
    description: '下单备注（顾客填写，可为空）',
  })
  remark?: string;

  @ApiProperty({
    type: [Object],
    description: '优惠拆解展示行（与服务详情页一致，前端直接渲染）',
  })
  breakdownItems: ClubVoucherOrderBreakdownItem[];
}

/** 创建订单响应：订单草稿 + 微信支付参数 */
export class ClubVoucherOrderResponseDto {
  @ApiProperty({ description: '业务订单号（草稿态 id）' })
  id: string;

  @ApiProperty({ description: '业务订单号（微信 out_trade_no）' })
  orderNo: string;

  @ApiPropertyOptional({
    example: 'VC20260810143000001',
    description: '团购券码（支付成功后返回）',
  })
  voucherCode?: string;

  @ApiProperty({ example: 'unpaid', description: '订单状态' })
  status: ClubVoucherOrderStatusValue;

  @ApiProperty({ example: 12850, description: '应付金额（分）' })
  amountFen: number;

  @ApiProperty({
    description: '微信支付参数；openid 未传时为 undefined（开发态）',
  })
  paymentParams?: ClubVoucherWechatPaymentParamsDto;

  @ApiPropertyOptional({
    example: true,
    description:
      '是否为幂等复用：true 表示本次请求命中了已创建的订单，未新建订单，此时不返回支付参数',
  })
  reused?: boolean;
}

/** 团购券订单列表响应（游标分页） */
export class ClubVoucherOrderListResponseDto {
  @ApiProperty({ type: [ClubVoucherOrderItemDto], description: '订单列表' })
  items: ClubVoucherOrderItemDto[];

  @ApiProperty({
    example: false,
    description: '是否还有下一页（等价于 nextCursor !== null，保留兼容字段）',
  })
  hasMore: boolean;

  @ApiProperty({
    example: 'v1:eyJrZXlzIjpbMTc2MTAwMDAwMDAwMF0sImlkIjoxOH0',
    nullable: true,
    description: '下一页游标；null 表示已到最后一页，需原样回传给 cursor 参数',
  })
  nextCursor: string | null;
}
