import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
} from 'class-validator';
import type { ClubAppliedPromotion } from '../club-products.types';
import {
  ClubProductPackageItemDto,
  ClubProductSpacePackageDto,
} from './club-product-package.dto';

export { ListClubProductsQueryDto } from './club-product-list.dto';
export {
  ClubProductPackageItemDto,
  ClubProductPackageItemSpecDto,
  ClubProductSpacePackageDto,
  ClubProductSpacePackageLineDto,
} from './club-product-package.dto';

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
    description: '会员售价（商品设定的 product.price，未乘等级折扣率），单位元',
  })
  memberPrice: number;

  @ApiPropertyOptional({
    example: '18',
    description: '活动折扣竞争胜出的活动 ID（非仅首单）；未命中活动时不返回',
  })
  @IsOptional()
  @IsString({ message: 'promotionId 必须是字符串' })
  promotionId?: string;

  @ApiPropertyOptional({
    example: 'first_order_discount',
    description:
      '活动竞争胜出的类型：discount / discount_day / first_order_discount；未命中活动时不返回',
  })
  @IsOptional()
  @IsString({ message: 'promotionType 必须是字符串' })
  promotionType?: string;

  @ApiPropertyOptional({
    example: 75,
    description: '活动竞争胜出的折扣率（0-100 数值）；75 表示 7.5 折',
  })
  @IsOptional()
  @IsInt({ message: 'discountRate 必须是整数' })
  discountRate?: number;

  @ApiPropertyOptional({
    example: '首单 7.5 折',
    description:
      '活动文案标签（命中活动折扣时返回；被会员等级折扣覆盖时仍返回，是否覆盖看 levelOverridden）',
  })
  @IsOptional()
  @IsString({ message: 'promotionTag 必须是字符串' })
  promotionTag?: string;

  @ApiProperty({
    example: 199,
    description:
      '单件最终展示价（等级折后单价与活动折后单价取低后 − 单件满减减免额，不含积分抵扣），单位元；多件下单请用订单预览接口',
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
    description:
      '等级折扣是否被活动折扣覆盖（true 时活动胜出、等级折扣项划线展示）',
  })
  @IsOptional()
  @IsBoolean({ message: 'levelOverridden 必须是布尔值' })
  levelOverridden?: boolean;

  @ApiPropertyOptional({
    example: 50,
    description:
      '单件口径满减减免金额（元，满减活动至多一个，满足门槛减一次）；无满减时不返回',
  })
  @IsOptional()
  reduceAmount?: number;

  @ApiPropertyOptional({
    description:
      '优惠活动展示列表（等级折扣项 + 活动竞争胜者项 + 达标满减项；等级折扣被覆盖时其项 overridden=true，活动项即使被覆盖也会返回）',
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
