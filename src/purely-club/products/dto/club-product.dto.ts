import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import {
  transformOptionalBoolean,
  transformOptionalInt,
} from '../../../purely-profit/stores/dto/store-response.dto';
import type { ClubAppliedPromotion } from '../club-products.types';
import type { SpacePackagePolicyValue } from '../../../purely-profit/marketing/marketing-space-package.constants';

const CLUB_SERVICE_PRODUCT_TYPE_VALUES = [
  'product',
  'package',
  'experience',
  'voucher',
] as const;

export type ClubServiceProductTypeValue =
  (typeof CLUB_SERVICE_PRODUCT_TYPE_VALUES)[number];

/** 商品套餐类型：none=普通券 / space_fixed=空间套餐 / catering_fixed=餐饮固定套餐 */
export type ClubProductPackageKind = 'none' | 'space_fixed' | 'catering_fixed';

export class ListClubProductsQueryDto {
  @ApiPropertyOptional({
    example: true,
    description: '是否仅返回精选/热门商品；首页可传 true',
  })
  @IsOptional()
  @Transform(transformOptionalBoolean)
  @IsBoolean({ message: 'featured 必须是布尔值' })
  featured?: boolean;

  @ApiPropertyOptional({
    example: 3,
    description: '按分类 ID 筛选；不传则返回全部分类',
  })
  @IsOptional()
  @Transform(transformOptionalInt)
  @IsInt({ message: 'categoryId 必须是整数' })
  @Min(1, { message: 'categoryId 必须大于等于 1' })
  categoryId?: number;

  @ApiPropertyOptional({
    example: 6,
    description: '返回条数上限；不传则按接口默认行为返回',
  })
  @IsOptional()
  @Transform(transformOptionalInt)
  @IsInt({ message: 'limit 必须是整数' })
  @Min(1, { message: 'limit 必须大于等于 1' })
  @Max(50, { message: 'limit 必须小于等于 50' })
  limit?: number;

  @ApiPropertyOptional({
    example: 27,
    description:
      '游标分页：取上一页最后一条商品的 id，按 id 倒序翻页；与 limit 搭配使用',
  })
  @IsOptional()
  @Transform(transformOptionalInt)
  @IsInt({ message: 'cursor 必须是整数' })
  @Min(1, { message: 'cursor 必须大于 0' })
  cursor?: number;

  @ApiPropertyOptional({
    example: '泡澡',
    description:
      '商品名称模糊搜索关键字；不传或空串返回全部，最长 30 个字符，不支持通配符',
  })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString({ message: 'keyword 必须是字符串' })
  @MaxLength(30, { message: '搜索关键字长度不能超过 30 个字符' })
  @Matches(/^[^%_\\]*$/, {
    message: '搜索关键字不能包含通配符 %、_ 或反斜杠',
  })
  keyword?: string;
}

/** C 端空间套餐明细行快照（金额分；单份口径） */
export class ClubProductSpacePackageLineDto {
  @ApiProperty({
    enum: ['goods', 'service'],
    description: '行类型：goods=实物商品 / service=服务项目',
  })
  kind: 'goods' | 'service';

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

  @ApiPropertyOptional({ description: '商品图片快照' })
  imageUrl?: string;

  @ApiPropertyOptional({
    example: '',
    description: '规范化规格签名（规格选项 ID 升序逗号拼接；无规格为空串）',
  })
  specSignature?: string;

  @ApiPropertyOptional({
    type: [Object],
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

  @ApiProperty({ example: 20, description: '每份套餐数量（单份口径）' })
  quantityPerPack: number;

  @ApiPropertyOptional({ example: 1000, description: '基础单价快照（分）' })
  basePriceFen?: number;

  @ApiPropertyOptional({ example: 300, description: '规格加价合计快照（分）' })
  specExtraAmountFen?: number;

  @ApiProperty({ example: 1300, description: '单位参考原价（分，含规格加价）' })
  unitPriceFen: number;

  @ApiPropertyOptional({
    example: 30,
    description: '单次服务参考分钟（仅服务行）',
  })
  serviceMinutes?: number;

  @ApiProperty({
    example: 24000,
    description:
      '每份套餐中该行参考原价（分 = unitPriceFen × quantityPerPack）',
  })
  lineAmountFen: number;

  @ApiProperty({ example: 0, description: '排序值' })
  sortOrder: number;
}

/** C 端空间套餐展示快照（空间规则 + 内容明细 + 适用空间类型） */
export class ClubProductSpacePackageDto {
  @ApiProperty({
    enum: ['no_fee', 'waived', 'included_minutes', 'separately_timed'],
    description:
      '空间规则：no_fee=不收空间费 / waived=本次免空间费 / included_minutes=含 N 分钟超时另计 / separately_timed=空间费另计',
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
    description: '本次包含的空间参考原价（分，仅展示不参与收费）',
  })
  referenceSpacePriceFen: number;

  @ApiPropertyOptional({ description: '空间套餐到店使用说明' })
  usageNotes?: string;

  @ApiProperty({
    type: [Object],
    description:
      '适用空间类型 [{ spaceTypeId, name }]；空数组表示本店全部空间类型',
  })
  applicableSpaceTypes: Array<{ spaceTypeId: string; name: string }>;

  @ApiProperty({ type: [ClubProductSpacePackageLineDto] })
  lines: ClubProductSpacePackageLineDto[];

  @ApiProperty({
    example: 39800,
    description: '每份套餐参考原价合计（分 = 各行单份参考原价 + 空间参考原价）',
  })
  originalAmountFen: number;

  @ApiProperty({
    example: 99,
    description: '每单最大可购买份数（限购规则与展开总量上限共同约束）',
  })
  maxPurchaseQuantity: number;

  @ApiProperty({
    example: '整券一次使用，开台时核销绑定，不可拆分',
    description: '整券使用限制说明',
  })
  singleUseDescription: string;
}

/** C 端餐饮固定套餐明细规格快照 */
export class ClubProductPackageItemSpecDto {
  @ApiProperty({ example: '11', description: '规格选项 ID' })
  specOptionId: string;

  @ApiProperty({ example: '大份', description: '规格选项名称' })
  name: string;

  @ApiPropertyOptional({ example: '份量', description: '规格组名称' })
  groupName?: string;

  @ApiProperty({ example: 2, description: '规格加价（元）' })
  extraPrice: number;

  @ApiProperty({ example: 0, description: '排序值' })
  sortOrder: number;
}

/** C 端餐饮固定套餐明细行快照 */
export class ClubProductPackageItemDto {
  @ApiProperty({ example: '12', description: '扫码点餐菜单菜品 ID' })
  menuProductId: string;

  @ApiProperty({ example: '招牌牛肉面', description: '菜品名称快照' })
  menuProductName: string;

  @ApiPropertyOptional({ description: '菜品图片快照' })
  @IsOptional()
  @IsString()
  imageUrl?: string;

  @ApiPropertyOptional({ example: '主食', description: '分类名称快照' })
  categoryName?: string;

  @ApiProperty({
    type: [String],
    example: ['11', '23'],
    description: '规范化排序后的规格选项 ID 列表',
  })
  specOptionIds: string[];

  @ApiProperty({
    type: [String],
    example: ['大份', '加辣'],
    description: '规格名称快照列表',
  })
  specNames: string[];

  @ApiProperty({
    type: [ClubProductPackageItemSpecDto],
    description: '规格明细快照',
  })
  specs: ClubProductPackageItemSpecDto[];

  @ApiProperty({ example: 1, description: '每份套餐中该菜品数量' })
  quantity: number;

  @ApiProperty({ example: 24, description: '单份菜品原价（元）' })
  unitPrice: number;

  @ApiProperty({ example: 24, description: '每份套餐该菜品行原价（元）' })
  lineAmount: number;

  @ApiProperty({ example: 0, description: '排序值' })
  sortOrder: number;
}

export class ClubProductDto {
  @ApiProperty({ example: '1', description: '商品 ID' })
  @IsString({ message: '商品 ID 必须是字符串' })
  id: string;

  @ApiProperty({ example: '经典养护套餐', description: '商品名称' })
  @IsString({ message: '商品名称必须是字符串' })
  name: string;

  @ApiPropertyOptional({ example: '1', description: '关联分类 ID' })
  @IsOptional()
  @IsString({ message: '分类 ID 必须是字符串' })
  categoryId?: string;

  @ApiPropertyOptional({
    example: '推拿按摩',
    description: '分类名称（展示用）',
  })
  @IsOptional()
  @IsString({ message: '分类名称必须是字符串' })
  categoryName?: string;

  @ApiPropertyOptional({
    example: '服务内容',
    description: '服务描述标题（商家自定义，如"服务内容"、"注意事项"等）',
  })
  @IsOptional()
  @IsString({ message: '描述标题必须是字符串' })
  descriptionTitle?: string;

  @ApiProperty({
    example: '深层清洁 + 补水保湿，恢复肌肤光泽活力',
    description: '商品描述',
  })
  @IsString({ message: '商品描述必须是字符串' })
  description: string;

  @ApiProperty({ example: '', description: '封面图 URL；无图时返回空字符串' })
  @IsString({ message: '封面图必须是字符串' })
  coverImage: string;

  @ApiProperty({ example: 288, description: '原价，单位元' })
  originalPrice: number;

  @ApiProperty({
    example: 199,
    description: '会员基准价（仅含等级折扣），单位元',
  })
  memberPrice: number;

  @ApiPropertyOptional({
    example: '18',
    description: '命中的首单优惠活动 ID；未命中时不返回',
  })
  @IsOptional()
  @IsString({ message: 'promotionId 必须是字符串' })
  promotionId?: string;

  @ApiPropertyOptional({
    example: 'first_order_discount',
    description: '命中的活动类型；当前仅支持首单优惠',
  })
  @IsOptional()
  @IsString({ message: 'promotionType 必须是字符串' })
  promotionType?: string;

  @ApiPropertyOptional({
    example: 75,
    description: '命中的折扣率；75 表示 7.5 折',
  })
  @IsOptional()
  @IsInt({ message: 'discountRate 必须是整数' })
  discountRate?: number;

  @ApiPropertyOptional({
    example: '首单 7.5 折',
    description: '活动文案标签；命中首单优惠时返回',
  })
  @IsOptional()
  @IsString({ message: 'promotionTag 必须是字符串' })
  promotionTag?: string;

  @ApiProperty({
    example: 199,
    description: '最终价格（叠加所有优惠后），单位元',
  })
  finalPrice: number;

  @ApiPropertyOptional({
    example: 0.9,
    nullable: true,
    description: '会员等级折扣率（0~1），如 0.9 表示 9 折；null 表示无等级折扣',
  })
  @IsOptional()
  memberDiscountRate?: number | null;

  @ApiPropertyOptional({
    example: false,
    description: '等级折扣是否被活动折扣覆盖（前端划线展示）',
  })
  @IsOptional()
  @IsBoolean({ message: 'levelOverridden 必须是布尔值' })
  levelOverridden?: boolean;

  @ApiPropertyOptional({
    example: 50,
    description: '满减减免金额（元）；无满减时不返回',
  })
  @IsOptional()
  reduceAmount?: number;

  @ApiPropertyOptional({
    description: '已应用的优惠活动列表（折扣竞争 + 满减叠加）',
    type: [Object],
  })
  @IsOptional()
  @IsArray({ message: 'appliedPromotions 必须是数组' })
  appliedPromotions?: ClubAppliedPromotion[];

  @ApiPropertyOptional({
    example: 89,
    description:
      '总节省金额（元）= 原价 - 最终价（不含积分抵扣）；无优惠时不返回',
  })
  @IsOptional()
  totalSavingAmount?: number;

  @ApiProperty({
    example: 'package',
    enum: CLUB_SERVICE_PRODUCT_TYPE_VALUES,
    description: '服务商品类型',
  })
  @IsIn(CLUB_SERVICE_PRODUCT_TYPE_VALUES, { message: '服务商品类型不合法' })
  type: ClubServiceProductTypeValue;

  @ApiPropertyOptional({
    example: 'scan_ordering',
    enum: ['space', 'scan_ordering'],
    description:
      '券用途：space=空间/非餐饮团购券，scan_ordering=餐饮扫码点餐固定套餐券',
  })
  usage?: 'space' | 'scan_ordering';

  @ApiPropertyOptional({ example: 7, description: '团购券有效天数' })
  validDays?: number;

  @ApiPropertyOptional({ example: 1, description: '当前套餐模板版本号' })
  packageVersion?: number;

  @ApiPropertyOptional({ example: '双人套餐', description: '套餐名称快照' })
  packageName?: string;

  @ApiPropertyOptional({
    example: '含 2 份主食与 2 杯饮品，到店出示券码由店员核销',
    description: '套餐权益说明快照',
  })
  rightsDescription?: string;

  @ApiPropertyOptional({
    example: 128,
    description: '每份套餐菜品原价合计（元）',
  })
  packageOriginalAmount?: number;

  @ApiPropertyOptional({
    type: [ClubProductPackageItemDto],
    description: '固定套餐明细快照（仅餐饮固定套餐返回）',
  })
  packageItems?: ClubProductPackageItemDto[];

  @ApiProperty({
    enum: ['none', 'space_fixed', 'catering_fixed'],
    description: '套餐类型：普通券 / 空间套餐 / 餐饮固定套餐',
  })
  packageKind: ClubProductPackageKind;

  @ApiPropertyOptional({
    type: ClubProductSpacePackageDto,
    description: '空间套餐内容、空间费用规则与限制（仅空间套餐返回）',
  })
  spacePackage?: ClubProductSpacePackageDto;

  @ApiProperty({
    example: ['热销', '护理'],
    description: '商品标签',
    type: [String],
  })
  @IsArray({ message: '商品标签必须是数组' })
  @IsString({ each: true, message: '商品标签项必须是字符串' })
  tags: string[];

  @ApiProperty({ example: true, description: '是否热门/精选' })
  @IsBoolean({ message: '热门标记必须是布尔值' })
  isHot: boolean;

  @ApiProperty({
    example: true,
    description:
      '是否展示「限时团购」标签（团购券商品开关；false 表示商家已关闭）',
  })
  @IsBoolean({ message: '限时团购标签开关必须是布尔值' })
  showGroupBuyTag: boolean;

  @ApiProperty({ example: true, description: '是否上架' })
  @IsBoolean({ message: 'isActive 必须是布尔值' })
  isActive: boolean;

  @ApiProperty({ example: 30, description: '剩余库存' })
  @IsInt({ message: '库存必须是整数' })
  stock: number;

  @ApiPropertyOptional({ example: 60, description: '服务时长（分钟）' })
  @IsOptional()
  @IsInt({ message: '服务时长必须是整数' })
  durationMinutes?: number;

  @ApiPropertyOptional({ example: 1, description: '适用人数' })
  @IsOptional()
  @IsInt({ message: '适用人数必须是整数' })
  personCount?: number;

  @ApiPropertyOptional({
    example: '单次服务约 60 分钟 · 适用 1 人',
    description: '有效期或服务说明',
  })
  @IsOptional()
  @IsString({ message: '有效期说明必须是字符串' })
  validityDesc?: string;

  @ApiProperty({ example: 1715000000000, description: '创建时间戳（毫秒）' })
  createdAt: number;

  @ApiPropertyOptional({
    example: 1715086399999,
    description: '最后更新时间戳（毫秒）',
  })
  @IsOptional()
  updatedAt?: number;
}

export class ClubProductsResponseDto {
  @ApiProperty({ type: [ClubProductDto], description: '商品列表' })
  items: ClubProductDto[];

  @ApiProperty({
    example: 27,
    nullable: true,
    description: '下一页游标（本页最后一条商品的 id）；null 表示已无更多数据',
  })
  nextCursor: number | null;
}
