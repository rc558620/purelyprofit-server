// 空间会话-纯利宝团购券读取接口 DTO（商家开台读取券码回填表单）
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsInt, IsOptional, IsString, MaxLength, Min } from 'class-validator';
import { Type } from 'class-transformer';

/** 读取团购券入参 */
export class ReadSpaceSessionVoucherDto {
  /**
   * @deprecated 门店以服务端「当前登录会员门店」为准，本字段不再参与鉴权与归属校验，
   * 仅保留以便老客户端（whitelist 校验）不报 400。
   */
  @ApiPropertyOptional({
    example: 18,
    description:
      '（已废弃）门店 ID：服务端按当前登录会员门店解析，传入值会被忽略',
    deprecated: true,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'storeId 必须是整数' })
  @Min(1, { message: 'storeId 必须大于等于 1' })
  storeId?: number;

  @ApiPropertyOptional({
    example: 7,
    description:
      '目标空间 ID：传入后校验套餐适用性（空间类型/容量）并签发绑定该空间的 openQuoteVersion',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: '空间 ID 必须是整数' })
  @Min(1, { message: '空间 ID 必须大于等于 1' })
  spaceId?: number;

  @ApiProperty({ example: 'VC20260810143000001', description: '团购券码' })
  @IsString({ message: '团购券码必须是字符串' })
  @MaxLength(50, { message: '团购券码最长 50 个字符' })
  voucherCode: string;
}

/** 开台计费预配置：团购券商品上保存的开台字段，供读取券码后快速回填 */
export class SpaceSessionVoucherBillingConfigDto {
  @ApiProperty({
    example: 'items',
    description:
      '计费方式：items=纯消费 timed=纯计时 mixed=混合 countdown=倒计时',
  })
  billingMode: string;

  @ApiPropertyOptional({
    example: 4000,
    description: '计时单价（分，billingMode=timed/mixed 时有效）',
  })
  hourlyRateFen: number | null;

  @ApiPropertyOptional({
    example: 60,
    description: '预设时长（分钟，billingMode=countdown 时有效）',
  })
  countdownMinutes: number | null;

  @ApiPropertyOptional({
    example: 2000,
    description: '台位费（分，billingMode=countdown 时有效）',
  })
  countdownPriceFen: number | null;

  @ApiProperty({
    example: false,
    description: '到时自动结账（billingMode=countdown 时有效）',
  })
  autoCheckout: boolean;
}

/** 空间套餐冻结明细行（读券回填；不含成本） */
export class SpaceSessionVoucherPackageLineDto {
  @ApiProperty({ example: 101, description: '券单冻结行 ID（开台分配技师用）' })
  lineId: number;

  @ApiProperty({ example: 'service', description: '行类型：goods / service' })
  kind: 'goods' | 'service';

  @ApiPropertyOptional({ example: '12', description: '实物商品 ID' })
  productId?: string;

  @ApiProperty({ example: '精油', description: '商品或服务名称快照' })
  productName: string;

  @ApiPropertyOptional({ example: '次', description: '单位快照' })
  unit?: string;

  @ApiPropertyOptional({ example: '酒水', description: '分类名快照' })
  categoryName?: string;

  @ApiPropertyOptional({ example: 'https://...', description: '图片快照' })
  imageUrl?: string;

  @ApiPropertyOptional({ description: '规格签名快照' })
  specSignature?: string;

  @ApiPropertyOptional({
    description:
      '规格快照 [{ specOptionId, groupName?, name, extraPriceFen, sortOrder }]',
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

  @ApiProperty({ example: 1, description: '每份数量（单份口径）' })
  quantityPerPack: number;

  @ApiProperty({ example: 2, description: '购买份数' })
  purchaseQuantity: number;

  @ApiProperty({
    example: 2,
    description: '展开总量 = 每份数量 × 购买份数',
  })
  totalQuantity: number;

  @ApiProperty({ example: 3000, description: '单位参考原价（分）' })
  unitOriginalPriceFen: number;

  @ApiProperty({
    example: 6000,
    description: '展开总参考原价（分）= 单位参考原价 × 展开总量',
  })
  lineOriginalAmountFen: number;

  @ApiPropertyOptional({
    example: 30,
    description: '单次服务参考分钟（服务行）',
  })
  serviceMinutes?: number;

  @ApiPropertyOptional({
    example: 3,
    description: '关联提成服务 ID（仅具备 commission:view 时返回）',
  })
  commissionServiceId?: number;

  @ApiPropertyOptional({
    example: '推拿',
    description: '关联提成服务名称（仅具备 commission:view 时返回）',
  })
  commissionServiceName?: string;

  @ApiProperty({ example: 0, description: '展示顺序' })
  sortOrder: number;
}

/** 空间套餐适用空间类型快照 */
export class SpaceSessionVoucherApplicableSpaceTypeDto {
  @ApiProperty({ example: '5', description: '空间类型 ID' })
  spaceTypeId: string;

  @ApiProperty({ example: '小包', description: '空间类型名称快照' })
  name: string;
}

/** 券单冻结的空间套餐快照（读券回填） */
export class SpaceSessionVoucherPackageDto {
  @ApiProperty({ example: 9, description: '套餐模板版本记录 ID' })
  versionId: number;

  @ApiProperty({ example: 2, description: '套餐模板版本号' })
  version: number;

  @ApiProperty({ example: '欢聚套餐', description: '套餐名称快照' })
  packageName: string;

  @ApiPropertyOptional({ example: 4, description: '适用人数快照' })
  personCount: number | null;

  @ApiPropertyOptional({ example: 30, description: '有效天数快照' })
  validDays: number | null;

  @ApiProperty({
    example: 'waived',
    description:
      '空间规则：no_fee 不收空间费 / waived 本次免空间费 / included_minutes 含 N 分钟超时另计 / separately_timed 空间费另计',
  })
  spacePolicy: 'no_fee' | 'waived' | 'included_minutes' | 'separately_timed';

  @ApiProperty({ example: '本次免空间费', description: '空间规则中文标签' })
  spacePolicyLabel: string;

  @ApiProperty({
    example: '本次开台至结账免空间费',
    description: '空间费用规则说明',
  })
  feeDescription: string;

  @ApiPropertyOptional({ example: 180, description: '包含分钟（含时规则）' })
  includedMinutes?: number;

  @ApiPropertyOptional({
    example: 6000,
    description: '超时/另计小时费率（分）',
  })
  hourlyRateFen?: number;

  @ApiProperty({ example: 0, description: '空间参考原价（分，仅展示）' })
  referenceSpacePriceFen: number;

  @ApiPropertyOptional({
    example: '请提前 1 天预约',
    description: '使用说明快照',
  })
  usageNotes?: string;

  @ApiProperty({
    type: [SpaceSessionVoucherApplicableSpaceTypeDto],
    description: '适用空间类型（空数组表示本店全部空间类型）',
  })
  applicableSpaceTypes: SpaceSessionVoucherApplicableSpaceTypeDto[];

  @ApiProperty({
    example: 68000,
    description: '每份参考原价合计（分，仅展示）',
  })
  originalAmountFen: number;

  @ApiProperty({ type: [SpaceSessionVoucherPackageLineDto] })
  lines: SpaceSessionVoucherPackageLineDto[];
}

/** 读券适用性/可履约性问题项 */
export class SpaceSessionVoucherIssueDto {
  @ApiProperty({
    example: 'goods_stock_shortage',
    description:
      '问题类型：goods_unavailable / goods_inactive / goods_stock_shortage / space_unavailable / space_type_not_applicable / capacity_exceeded',
  })
  kind: string;

  @ApiProperty({ example: '套餐商品「啤酒」库存不足', description: '中文原因' })
  message: string;

  @ApiPropertyOptional({ example: '12', description: '涉及商品 ID' })
  productId?: string;

  @ApiPropertyOptional({ example: 20, description: '所需数量' })
  requiredQuantity?: number;

  @ApiPropertyOptional({ example: 5, description: '当前可用库存' })
  availableStock?: number;
}

/** 目标空间适用性（读券传入 spaceId 时返回） */
export class SpaceSessionVoucherApplicabilityDto {
  @ApiProperty({ example: 7, description: '目标空间 ID' })
  spaceId: number;

  @ApiProperty({ example: true, description: '当前空间是否可用于履约该套餐' })
  applicable: boolean;

  @ApiProperty({ type: [SpaceSessionVoucherIssueDto] })
  issues: SpaceSessionVoucherIssueDto[];
}

/** 实物商品可履约性只读检查（读券不预占、不扣减库存） */
export class SpaceSessionVoucherFeasibilityDto {
  @ApiProperty({ example: true, description: '当前实物商品是否可履约' })
  feasible: boolean;

  @ApiProperty({ type: [SpaceSessionVoucherIssueDto] })
  issues: SpaceSessionVoucherIssueDto[];
}

/** 读取团购券响应：开台表单回填信息 */
export class ReadSpaceSessionVoucherResponseDto {
  @ApiProperty({ example: 'chunlibao', description: '团购平台' })
  platform: string;

  @ApiProperty({ example: 'VC20260810143000001', description: '团购券码' })
  voucherCode: string;

  @ApiPropertyOptional({
    example: '张先生',
    description: '顾客姓名（purelyClub 昵称）',
  })
  guestName: string | null;

  @ApiPropertyOptional({ example: '13800138000', description: '客人电话' })
  guestPhone: string | null;

  @ApiPropertyOptional({ example: 2, description: '到店人数' })
  personCount: number | null;

  @ApiProperty({ example: 'member', description: '顾客类型' })
  guestType: string;

  @ApiProperty({ example: 12850, description: '券面金额（分）' })
  faceAmountFen: number;

  @ApiProperty({ example: 20000, description: 'purelyClub 在途余额（分）' })
  balanceFen: number;

  @ApiProperty({ example: '小包套餐', description: '购买商品名称' })
  productName: string;

  @ApiProperty({ example: 1, description: '购买数量' })
  quantity: number;

  @ApiProperty({ example: 'pending', description: '券状态' })
  status: string;

  /** 开台计费预配置（券对应团购券商品；无配置时为空） */
  @ApiPropertyOptional({
    type: SpaceSessionVoucherBillingConfigDto,
    nullable: true,
  })
  billing?: SpaceSessionVoucherBillingConfigDto | null;

  @ApiProperty({
    enum: ['none', 'space_fixed', 'catering_fixed'],
    description:
      '套餐类型：none 普通券 / space_fixed 非餐饮空间套餐 / catering_fixed 餐饮固定套餐；由权威字段派生',
  })
  packageKind: 'none' | 'space_fixed' | 'catering_fixed';

  @ApiPropertyOptional({
    example: 123,
    description: '空间套餐券单 ID（开台确认时回传 voucherOrderId）',
  })
  voucherOrderId?: number;

  @ApiPropertyOptional({ example: 'VO2026...', description: '券单业务订单号' })
  orderNo?: string;

  @ApiPropertyOptional({
    type: SpaceSessionVoucherPackageDto,
    nullable: true,
    description: '冻结空间套餐快照（仅 packageKind=space_fixed 时返回）',
  })
  spacePackage?: SpaceSessionVoucherPackageDto | null;

  @ApiPropertyOptional({
    example: 'spq1_0123456789abcdef0123456789abcdef',
    nullable: true,
    description:
      '空间套餐开台凭证：绑定券单版本 + 目标空间，开台确认时回传 openQuoteVersion；未传目标空间时为 null',
  })
  openQuoteVersion?: string | null;

  @ApiPropertyOptional({
    type: SpaceSessionVoucherApplicabilityDto,
    nullable: true,
    description: '目标空间适用性（仅空间套餐且传入 spaceId 时返回）',
  })
  applicability?: SpaceSessionVoucherApplicabilityDto | null;

  @ApiPropertyOptional({
    type: SpaceSessionVoucherFeasibilityDto,
    nullable: true,
    description: '实物商品只读可履约检查（仅空间套餐时返回，不预占库存）',
  })
  feasibility?: SpaceSessionVoucherFeasibilityDto | null;

  @ApiPropertyOptional({
    example: true,
    description: '计费是否已锁定（空间套餐为 true，前端不得改选计费模式/费率）',
  })
  billingLocked?: boolean;

  @ApiPropertyOptional({
    example: true,
    description:
      '历史普通券缺少计费快照（商品已转为套餐），需人工确认开台计费方式后再开台',
  })
  billingMissing?: boolean;
}
