// 非餐饮团购套餐（空间套餐）的输入/输出契约：金额入参沿用元（旧 API 风格），新字段显式标注单位
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsPositive,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import {
  MARKETING_SPACE_PACKAGE_MAX_INCLUDED_MINUTES,
  MARKETING_SPACE_PACKAGE_MAX_LINES,
  MARKETING_SPACE_PACKAGE_MAX_QUANTITY,
  MARKETING_SPACE_PACKAGE_MAX_SERVICE_MINUTES,
  MARKETING_SPACE_PACKAGE_MAX_SPEC_OPTIONS,
  MARKETING_SPACE_PACKAGE_SERVICE_NAME_MAX_LENGTH,
  MARKETING_SPACE_PACKAGE_USAGE_NOTES_MAX_LENGTH,
  SPACE_PACKAGE_LINE_KIND_VALUES,
  SPACE_PACKAGE_POLICY_VALUES,
  type SpacePackageLineKindValue,
  type SpacePackagePolicyValue,
} from '../marketing-space-package.constants';
import {
  transformNullableInt,
  transformNullableYuan,
  trimString,
} from './marketing-product-transforms';

/** 空间套餐内容行入参 */
export class MarketingProductSpacePackageLineInputDto {
  @ApiProperty({
    enum: SPACE_PACKAGE_LINE_KIND_VALUES,
    description: 'goods=实物商品（取本店商品库）/ service=服务项目（门店维护）',
  })
  @IsIn(SPACE_PACKAGE_LINE_KIND_VALUES, { message: '套餐行类型不合法' })
  kind: SpacePackageLineKindValue;

  @ApiPropertyOptional({
    example: 12,
    description: '本店商品 ID（kind=goods 必填）',
  })
  @IsOptional()
  @Transform(transformNullableInt)
  @IsInt({ message: '商品 ID 必须是整数' })
  @Min(1, { message: '商品 ID 不合法' })
  productId?: number;

  @ApiPropertyOptional({
    example: '推拿',
    description: '服务名称（kind=service 必填）',
  })
  @IsOptional()
  @IsString({ message: '服务名称必须是字符串' })
  @Transform(trimString)
  @MaxLength(MARKETING_SPACE_PACKAGE_SERVICE_NAME_MAX_LENGTH, {
    message: `服务名称最长 ${MARKETING_SPACE_PACKAGE_SERVICE_NAME_MAX_LENGTH} 个字符`,
  })
  name?: string;

  @ApiPropertyOptional({
    example: '次',
    description: '服务单位（kind=service 可选）',
  })
  @IsOptional()
  @IsString({ message: '服务单位必须是字符串' })
  @Transform(trimString)
  @MaxLength(20, { message: '服务单位最长 20 个字符' })
  unit?: string;

  @ApiProperty({
    example: 1,
    description: '每份数量（商品件数 / 服务次数），正整数',
  })
  @Transform(transformNullableInt)
  @IsInt({ message: '每份数量必须是整数' })
  @Min(1, { message: '每份数量必须大于 0' })
  @Max(MARKETING_SPACE_PACKAGE_MAX_QUANTITY, {
    message: `每份数量不能超过 ${MARKETING_SPACE_PACKAGE_MAX_QUANTITY}`,
  })
  quantity: number;

  @ApiPropertyOptional({
    example: 68,
    description: '服务参考单价，单位：元（kind=service 必填；商品取本店售价）',
  })
  @IsOptional()
  @Transform(transformNullableYuan)
  @IsNumber(
    { allowNaN: false, allowInfinity: false },
    { message: '服务参考单价必须是数字' },
  )
  @IsPositive({ message: '服务参考单价必须大于 0' })
  referencePrice?: number;

  @ApiPropertyOptional({
    example: 30,
    description: '单次服务参考时长，单位：分钟（仅服务行可选）',
  })
  @IsOptional()
  @Transform(transformNullableInt)
  @IsInt({ message: '服务参考时长必须是整数' })
  @Min(1, { message: '服务参考时长必须大于 0' })
  @Max(MARKETING_SPACE_PACKAGE_MAX_SERVICE_MINUTES, {
    message: `服务参考时长不能超过 ${MARKETING_SPACE_PACKAGE_MAX_SERVICE_MINUTES} 分钟`,
  })
  serviceMinutes?: number;

  @ApiPropertyOptional({
    example: 3,
    description: '可选关联提成服务 ID（仅服务行；不是服务售价或库存来源）',
  })
  @IsOptional()
  @Transform(transformNullableInt)
  @IsInt({ message: '提成服务 ID 必须是整数' })
  @Min(1, { message: '提成服务 ID 不合法' })
  commissionServiceId?: number;

  @ApiPropertyOptional({
    type: [Number],
    example: [11, 12],
    description:
      '实物商品规格选项 ID 列表（kind=goods 可选；选项顺序无关，服务端升序去重）',
  })
  @IsOptional()
  @IsArray({ message: '规格选项必须是数组' })
  @ArrayMaxSize(MARKETING_SPACE_PACKAGE_MAX_SPEC_OPTIONS, {
    message: `单行套餐规格选项最多 ${MARKETING_SPACE_PACKAGE_MAX_SPEC_OPTIONS} 个`,
  })
  @Type(() => Number)
  @IsInt({ each: true, message: '规格选项 ID 必须是整数' })
  @Min(1, { each: true, message: '规格选项 ID 不合法' })
  specOptionIds?: number[];

  @ApiPropertyOptional({ example: 0, description: '排序值' })
  @IsOptional()
  @Transform(transformNullableInt)
  @IsInt({ message: '排序值必须是整数' })
  @Min(0, { message: '排序值不能小于 0' })
  sortOrder?: number;
}

/** 空间套餐配置入参：内容行 + 空间规则 + 适用空间类型 + 使用说明 */
export class MarketingProductSpacePackageInputDto {
  @ApiProperty({
    type: [MarketingProductSpacePackageLineInputDto],
    description: '套餐内容行（至少 1 行，最多 50 行；仅商品/仅服务/商品+服务）',
  })
  @IsArray({ message: '套餐内容必须是数组' })
  @ArrayMinSize(1, { message: '套餐内容至少需要 1 行商品或服务' })
  @ArrayMaxSize(MARKETING_SPACE_PACKAGE_MAX_LINES, {
    message: `套餐内容最多 ${MARKETING_SPACE_PACKAGE_MAX_LINES} 行`,
  })
  @ValidateNested({ each: true })
  @Type(() => MarketingProductSpacePackageLineInputDto)
  lines: MarketingProductSpacePackageLineInputDto[];

  @ApiProperty({
    enum: SPACE_PACKAGE_POLICY_VALUES,
    description:
      '空间规则：no_fee=不收空间费 / waived=本次免空间费 / included_minutes=含 N 分钟超时另计 / separately_timed=空间费另计',
  })
  @IsIn(SPACE_PACKAGE_POLICY_VALUES, { message: '空间费用规则不合法' })
  spacePolicy: SpacePackagePolicyValue;

  @ApiPropertyOptional({
    example: 180,
    description:
      '含时规则包含时长，单位：分钟（spacePolicy=included_minutes 必填）',
  })
  @IsOptional()
  @Transform(transformNullableInt)
  @IsInt({ message: '包含时长必须是整数' })
  @Min(1, { message: '包含时长必须大于 0' })
  @Max(MARKETING_SPACE_PACKAGE_MAX_INCLUDED_MINUTES, {
    message: `包含时长不能超过 ${MARKETING_SPACE_PACKAGE_MAX_INCLUDED_MINUTES} 分钟`,
  })
  includedMinutes?: number;

  @ApiPropertyOptional({
    example: 60,
    description:
      '小时费率，单位：元/小时（included_minutes 为超时费率，separately_timed 为全程费率，均必填且大于 0）',
  })
  @IsOptional()
  @Transform(transformNullableYuan)
  @IsNumber(
    { allowNaN: false, allowInfinity: false },
    { message: '小时费率必须是数字' },
  )
  @IsPositive({ message: '小时费率必须大于 0' })
  hourlyRate?: number;

  @ApiPropertyOptional({
    example: 100,
    description:
      '本次包含的空间参考原价，单位：元（仅 waived / included_minutes 可填，仅展示不参与收费）',
  })
  @IsOptional()
  @Transform(transformNullableYuan)
  @IsNumber(
    { allowNaN: false, allowInfinity: false },
    { message: '空间参考原价必须是数字' },
  )
  @Min(0, { message: '空间参考原价不能小于 0' })
  referenceSpacePrice?: number;

  @ApiPropertyOptional({
    type: [Number],
    example: [3, 4],
    description: '适用空间类型 ID 列表（空表示本店全部空间类型可用）',
  })
  @IsOptional()
  @IsArray({ message: '适用空间类型必须是数组' })
  @ArrayMaxSize(100, { message: '适用空间类型最多选择 100 个' })
  @Type(() => Number)
  @IsInt({ each: true, message: '空间类型 ID 必须是整数' })
  @Min(1, { each: true, message: '空间类型 ID 不合法' })
  applicableSpaceTypeIds?: number[];

  @ApiPropertyOptional({
    example: '仅限小包/中包，每券整单一次核销，不可与会员卡/第二张券叠加',
    description: '空间套餐到店使用说明（最长 500 字）',
  })
  @IsOptional()
  @IsString({ message: '使用说明必须是字符串' })
  @Transform(trimString)
  @MaxLength(MARKETING_SPACE_PACKAGE_USAGE_NOTES_MAX_LENGTH, {
    message: `使用说明最长 ${MARKETING_SPACE_PACKAGE_USAGE_NOTES_MAX_LENGTH} 个字符`,
  })
  usageNotes?: string;
}

/** 空间套餐行规格快照响应（仅展示冻结的规格信息，加价已计入 unitPriceFen） */
export class MarketingProductSpacePackageLineSpecDto {
  @ApiProperty({ example: '11', description: '规格选项 ID 快照' })
  specOptionId: string;

  @ApiPropertyOptional({ example: '份量', description: '规格组名称快照' })
  groupName?: string;

  @ApiProperty({ example: '大份', description: '规格选项名称快照' })
  name: string;

  @ApiProperty({ example: 300, description: '规格加价快照（分）' })
  extraPriceFen: number;

  @ApiProperty({ example: 0, description: '排序值' })
  sortOrder: number;
}

/** 空间套餐内容行响应（价格快照单位：分） */
export class MarketingProductSpacePackageLineDto {
  @ApiProperty({ enum: SPACE_PACKAGE_LINE_KIND_VALUES })
  kind: SpacePackageLineKindValue;

  @ApiPropertyOptional({
    example: '12',
    description: '本店商品 ID（服务行为空）',
  })
  productId?: string;

  @ApiProperty({ example: '嘉士伯', description: '商品/服务名称快照' })
  productName: string;

  @ApiPropertyOptional({ example: '瓶' })
  unit?: string;

  @ApiPropertyOptional({ example: '啤酒' })
  categoryName?: string;

  @ApiPropertyOptional({ example: 'https://cdn.example.com/p.jpg' })
  imageUrl?: string;

  @ApiPropertyOptional({
    example: '',
    description: '规范化规格签名（规格选项 ID 升序逗号拼接；无规格为空串）',
  })
  specSignature?: string;

  @ApiPropertyOptional({
    type: [String],
    example: ['11', '12'],
    description: '规格选项 ID 列表（升序；无规格为空）',
  })
  specOptionIds?: string[];

  @ApiPropertyOptional({
    type: [MarketingProductSpacePackageLineSpecDto],
    description: '冻结的规格明细快照（选项 ID/组名/选项名/加价）',
  })
  specs?: MarketingProductSpacePackageLineSpecDto[];

  @ApiProperty({ example: 20, description: '每份数量' })
  quantityPerPack: number;

  @ApiPropertyOptional({
    example: 1000,
    description: '基础单价快照（分，商品基础售价/服务参考单价）',
  })
  basePriceFen?: number;

  @ApiPropertyOptional({ example: 300, description: '规格加价合计快照（分）' })
  specExtraAmountFen?: number;

  @ApiProperty({
    example: 1300,
    description: '单位参考原价（分，商品=基础价+规格加价；服务=参考单价）',
  })
  unitPriceFen: number;

  @ApiPropertyOptional({
    example: 600,
    description: '单位成本快照（分，仅商品行）',
  })
  unitCostFen?: number;

  @ApiPropertyOptional({
    example: 30,
    description: '单次服务参考分钟（仅服务行）',
  })
  serviceMinutes?: number;

  @ApiPropertyOptional({ example: '3', description: '关联提成服务 ID（可选）' })
  commissionServiceId?: string;

  @ApiPropertyOptional({ example: '推拿' })
  commissionServiceName?: string;

  @ApiProperty({
    example: 24000,
    description: '行参考原价小计（分 = unitPriceFen × quantityPerPack）',
  })
  lineAmountFen: number;

  @ApiProperty({ example: 0 })
  sortOrder: number;
}

/** 空间套餐当前版本响应 */
export class MarketingProductSpacePackageDto {
  @ApiProperty({ enum: SPACE_PACKAGE_POLICY_VALUES })
  spacePolicy: SpacePackagePolicyValue;

  @ApiPropertyOptional({ example: 180, description: '包含分钟数' })
  includedMinutes?: number;

  @ApiPropertyOptional({
    example: 6000,
    description: '超时/另计小时费率（分/小时）',
  })
  hourlyRateFen?: number;

  @ApiProperty({ example: 0, description: '空间参考原价（分，仅展示）' })
  referenceSpacePriceFen: number;

  @ApiPropertyOptional({ example: '仅限小包/中包' })
  usageNotes?: string;

  @ApiProperty({
    type: [Object],
    description:
      '适用空间类型 [{ spaceTypeId, name }]；空数组表示本店全部空间类型',
  })
  applicableSpaceTypes: Array<{ spaceTypeId: string; name: string }>;

  @ApiProperty({ type: [MarketingProductSpacePackageLineDto] })
  lines: MarketingProductSpacePackageLineDto[];

  @ApiProperty({ example: 39800, description: '每份参考原价合计（分）' })
  originalAmountFen: number;
}

/** 只读套餐报价响应 */
export class SpacePackageQuoteResponseDto {
  @ApiProperty({ type: MarketingProductSpacePackageDto })
  spacePackage: MarketingProductSpacePackageDto;

  @ApiProperty({ example: 39800, description: '每份参考原价合计（分）' })
  originalAmountFen: number;

  @ApiProperty({ example: 0, description: '其中空间参考原价（分，仅展示）' })
  spaceReferencePriceFen: number;

  @ApiProperty({ example: 999, description: '购买展开总量上限' })
  maxTotalQuantity: number;
}

/** 空间套餐配置可选项查询入参（服务端搜索/分页，避免截断导致商品不可达） */
export class SpacePackageOptionsQueryDto {
  @ApiPropertyOptional({
    example: 42,
    description: '门店 ID（可选；不传时按当前登录账号的会员管理门店解析）',
  })
  @IsOptional()
  @Transform(transformNullableInt)
  @IsInt({ message: '门店 ID 必须是整数' })
  @Min(1, { message: '门店 ID 不合法' })
  storeId?: number | null;

  @ApiPropertyOptional({
    example: '啤酒',
    description: '按商品名称/编码模糊搜索',
  })
  @IsOptional()
  @IsString({ message: '搜索关键词必须是字符串' })
  @Transform(trimString)
  @MaxLength(50, { message: '搜索关键词最长 50 个字符' })
  keyword?: string;

  @ApiPropertyOptional({ example: '啤酒', description: '按商品分类名筛选' })
  @IsOptional()
  @IsString({ message: '分类名称必须是字符串' })
  @Transform(trimString)
  @MaxLength(100, { message: '分类名称最长 100 个字符' })
  categoryName?: string;

  @ApiPropertyOptional({ example: 120, description: '上一页末尾商品 ID 游标' })
  @IsOptional()
  @Transform(transformNullableInt)
  @IsInt({ message: '游标必须是整数' })
  @Min(1, { message: '游标不合法' })
  cursor?: number;

  @ApiPropertyOptional({
    example: 100,
    description: '每页条数（1-200，默认 100）',
  })
  @IsOptional()
  @Transform(transformNullableInt)
  @IsInt({ message: '每页条数必须是整数' })
  @Min(1, { message: '每页条数必须大于 0' })
  @Max(200, { message: '每页条数不能超过 200' })
  limit?: number;
}

/** 模板配置可选项响应 */
export class SpacePackageOptionsResponseDto {
  @ApiProperty({
    type: [Object],
    description:
      '本店可售商品 [{ id, name, categoryName, unit, image, priceFen, stock, availableStock, specGroups }]',
  })
  products: Array<{
    id: string;
    name: string;
    categoryName: string;
    unit: string;
    image?: string;
    priceFen: number;
    /** 物理库存（仅展示原始库存，保存校验与配置页应以 availableStock 为准） */
    stock: number;
    /** 可用库存（物理库存 − 客存冻结 − 扫码预留，与保存校验同一口径） */
    availableStock: number;
    specGroups: Array<{
      id: string;
      name: string;
      selectMode: 'single' | 'multi';
      minSelect: number;
      maxSelect: number | null;
      sort: number;
      options: Array<{
        id: string;
        name: string;
        priceDelta: number;
        isDefault: boolean;
        isActive: boolean;
      }>;
    }>;
  }>;

  @ApiProperty({
    type: [Object],
    description: '可关联的提成服务配置 [{ id, name }]',
  })
  commissionServices: Array<{ id: string; name: string }>;

  @ApiProperty({
    type: [Object],
    description: '本店空间类型 [{ id, name, spaceCount }]',
  })
  spaceTypes: Array<{ id: string; name: string; spaceCount: number }>;

  @ApiProperty({
    example: true,
    description: '是否存在可用于履约的空间（false 时前端显示配置引导）',
  })
  hasAvailableSpace: boolean;

  @ApiPropertyOptional({
    example: '当前门店尚未配置可用空间，请先在空间管理中添加空间',
  })
  unavailableReason?: string;

  @ApiPropertyOptional({
    example: '120',
    nullable: true,
    description: '下一页商品游标；为 null/缺省表示已无更多商品',
  })
  nextCursor?: string | null;
}
