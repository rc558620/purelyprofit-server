// 纯利宝团购券订单：响应 DTO
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString } from 'class-validator';
import { type ClubVoucherOrderStatusValue } from '../club-voucher-orders.types';
import type { SpacePackagePolicyValue } from '../../../purely-profit/marketing/marketing-space-package.constants';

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
  @ApiProperty({ example: 17850, description: '应付金额（分，原价口径）' })
  originalAmountFen: number;

  @ApiProperty({ example: 5000, description: '优惠金额（分）' })
  discountAmountFen: number;

  @ApiProperty({ example: 12850, description: '实付金额（分）' })
  paidAmountFen: number;

  @ApiProperty({ example: 0, description: '积分抵扣金额（分）' })
  pointsDeductFen: number;

  @ApiProperty({ example: 0, description: '实际扣减积分个数' })
  pointsUsed: number;

  @ApiProperty({ example: 2, description: '到店人数（下单时落订单快照）' })
  personCount: number;

  @ApiPropertyOptional({
    example: true,
    description: '余额是否足以支付本单，用于前端展示余额不足提示',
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
    description: '会员价小计（分）= 商品会员价 × 数量',
  })
  memberAmountFen: number;

  @ApiProperty({ example: 6600, description: '活动折后小计（分，满减前）' })
  afterDiscountAmountFen: number;

  @ApiProperty({ example: 800, description: '整单满减金额（分）' })
  reduceFen: number;

  @ApiProperty({ example: 2200, description: '活动折扣优惠金额（分）' })
  promotionDiscountFen: number;

  @ApiPropertyOptional({ example: 'discount', description: '命中活动类型' })
  promotionType?: string | null;

  @ApiPropertyOptional({ example: '折扣', description: '命中活动标签' })
  promotionTag?: string | null;

  @ApiPropertyOptional({
    example: 75,
    description: '命中活动折扣率（0-100 整数）',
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

/** 团购券套餐明细规格快照 */
export class ClubVoucherOrderPackageItemSpecDto {
  @ApiProperty({ example: '11', description: '规格选项 ID 快照' })
  specOptionId: string;

  @ApiProperty({ example: '大份', description: '规格选项名称快照' })
  name: string;

  @ApiPropertyOptional({ example: '份量', description: '规格组名称快照' })
  @IsOptional()
  @IsString()
  groupName?: string;

  @ApiProperty({ example: 200, description: '规格加价快照（分）' })
  extraPriceFen: number;

  @ApiProperty({ example: 0, description: '排序值' })
  sortOrder: number;
}

/** 团购券套餐明细行快照（单份数量与购买展开总量分列） */
export class ClubVoucherOrderPackageItemDto {
  @ApiProperty({ example: '12', description: '菜单菜品 ID 快照' })
  menuProductId: string;

  @ApiProperty({ example: '招牌牛肉面', description: '菜品名称快照' })
  menuProductName: string;

  @ApiPropertyOptional({ example: '主食', description: '分类名称快照' })
  @IsOptional()
  @IsString()
  categoryName?: string;

  @ApiPropertyOptional({ description: '菜品图片快照' })
  @IsOptional()
  @IsString()
  imageUrl?: string;

  @ApiProperty({ example: 2, description: '每份套餐中该菜品数量（单份口径）' })
  quantityPerPack: number;

  @ApiProperty({ example: 3, description: '购买份数（与订单 quantity 一致）' })
  purchaseQuantity: number;

  @ApiProperty({ example: 6, description: '展开总量 = 单份数量 × 购买份数' })
  totalQuantity: number;

  @ApiProperty({ example: 2400, description: '单份菜品原价快照（分）' })
  unitPriceFen: number;

  @ApiProperty({ example: 14400, description: '展开总原价快照（分）' })
  lineAmountFen: number;

  @ApiProperty({ example: 0, description: '排序值' })
  sortOrder: number;

  @ApiProperty({
    type: [ClubVoucherOrderPackageItemSpecDto],
    description: '规格明细快照',
  })
  specs: ClubVoucherOrderPackageItemSpecDto[];
}

/** 团购券订单空间套餐明细行快照（金额分；lineAmountFen 为按购买份数展开后的总参考原价） */
export class ClubVoucherOrderSpacePackageLineDto {
  @ApiProperty({
    enum: ['goods', 'service'],
    description: '行类型：goods=实物商品 / service=服务项目',
  })
  kind: 'goods' | 'service';

  @ApiPropertyOptional({
    example: '12',
    description: '实物商品 ID（服务行为空）',
  })
  productId?: string;

  @ApiProperty({ example: '嘉士伯', description: '商品或服务名称快照' })
  productName: string;

  @ApiPropertyOptional({ example: '瓶' })
  unit?: string;

  @ApiPropertyOptional({ example: '啤酒' })
  categoryName?: string;

  @ApiPropertyOptional({ description: '商品图片快照' })
  imageUrl?: string;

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

  @ApiPropertyOptional({ description: '规格名称快照列表（便于直接展示）' })
  specNames?: string[];

  @ApiProperty({ example: 20, description: '每份套餐数量（单份口径）' })
  quantityPerPack: number;

  @ApiProperty({ example: 1, description: '购买份数（与订单 quantity 一致）' })
  purchaseQuantity: number;

  @ApiProperty({ example: 20, description: '展开总量 = 每份数量 × 购买份数' })
  totalQuantity: number;

  @ApiPropertyOptional({ example: 1200, description: '规格签名快照' })
  specSignature?: string;

  @ApiPropertyOptional({ example: 1000, description: '基础单价快照（分）' })
  basePriceFen?: number;

  @ApiPropertyOptional({ example: 200, description: '规格加价合计快照（分）' })
  specExtraAmountFen?: number;

  @ApiProperty({
    example: 1200,
    description: '单位参考原价快照（分，含规格加价）',
  })
  unitPriceFen: number;

  @ApiProperty({
    example: 24000,
    description: '展开总参考原价快照（分 = unitPriceFen × totalQuantity）',
  })
  lineAmountFen: number;

  @ApiPropertyOptional({
    example: 30,
    description: '单次服务参考分钟（仅服务行）',
  })
  serviceMinutes?: number;

  @ApiProperty({ example: 0, description: '排序值' })
  sortOrder: number;
}

/** 团购券订单空间套餐冻结快照（不展示成本/提成） */
export class ClubVoucherOrderSpacePackageDto {
  @ApiProperty({
    enum: ['no_fee', 'waived', 'included_minutes', 'separately_timed'],
    description:
      '空间规则：不收空间费 / 本次免空间费 / 含 N 分钟超时另计 / 空间费另计',
  })
  spacePolicy: SpacePackagePolicyValue;

  @ApiProperty({ example: '本次免空间费', description: '空间规则中文标签' })
  spacePolicyLabel: string;

  @ApiProperty({
    example: '本次开台至结账免空间费',
    description: '空间费用规则展示文案',
  })
  feeDescription: string;

  @ApiPropertyOptional({ example: 180, description: '包含分钟数（含时规则）' })
  includedMinutes?: number;

  @ApiPropertyOptional({
    example: 6000,
    description: '超时/另计小时费率（分/小时）',
  })
  hourlyRateFen?: number;

  @ApiProperty({
    example: 10000,
    description: '冻结的空间参考原价（分，仅展示不参与收费）',
  })
  referenceSpacePriceFen: number;

  @ApiPropertyOptional({ description: '空间套餐到店使用说明快照' })
  usageNotes?: string;

  @ApiProperty({
    type: [Object],
    description:
      '适用空间类型快照 [{ spaceTypeId, name }]；空数组表示本店全部空间类型',
  })
  applicableSpaceTypes: Array<{ spaceTypeId: string; name: string }>;

  @ApiProperty({ type: [ClubVoucherOrderSpacePackageLineDto] })
  lines: ClubVoucherOrderSpacePackageLineDto[];

  @ApiProperty({
    example: 39800,
    description: '每份套餐参考原价合计（分，按冻结快照还原，含空间参考原价）',
  })
  originalAmountFen: number;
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

  @ApiProperty({ example: 17850, description: '应付金额（分）' })
  originalAmountFen: number;

  @ApiProperty({ example: 5000, description: '优惠金额（分）' })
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
