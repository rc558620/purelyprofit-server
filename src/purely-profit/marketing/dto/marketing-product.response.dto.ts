import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsPositive,
  Min,
} from 'class-validator';
import {
  type MarketingProductBillingModeValue,
  type MarketingProductTypeValue,
  type VoucherUsageValue,
} from '../marketing.utils';
import { MarketingProductPackageItemDto } from './marketing-product-package.dto';
import { MarketingProductSpacePackageDto } from './marketing-product-space-package.dto';

/**
 * 自动计算费率入参：售价 + 时长 → 元/小时 或 元/次
 */
export class CalculateTimingPriceDto {
  @ApiProperty({ example: 98, description: '产品售价（元）' })
  @IsNumber(
    { allowNaN: false, allowInfinity: false },
    { message: '售价必须是数字' },
  )
  @IsPositive({ message: '售价必须大于 0' })
  price: number;

  @ApiProperty({ example: 45, description: '服务时长/预设时长（分钟）' })
  @IsInt({ message: '时长必须是整数' })
  @Min(1, { message: '时长必须大于 0' })
  durationMinutes: number;

  @ApiPropertyOptional({
    example: 'per_hour',
    enum: ['per_hour', 'per_session'],
    description:
      '计算模式：per_hour=按小时折算（计时单价，默认）；per_session=整次价格（倒计时台位费=售价）',
  })
  @IsOptional()
  @IsIn(['per_hour', 'per_session'], { message: '计算模式不合法' })
  mode?: 'per_hour' | 'per_session';
}

/**
 * 自动计算费率响应：费率（元/小时 或 元/次）
 */
export class CalculateTimingPriceResponseDto {
  @ApiProperty({
    example: 130.67,
    description: '费率（per_hour=元/小时；per_session=元/次）',
  })
  rate: number;
}

/**
 * 营销产品分类 DTO
 */
export class MarketingProductCategoryDto {
  @ApiProperty({ example: '1' })
  id: string;

  @ApiProperty({ example: '推拿按摩' })
  name: string;

  @ApiPropertyOptional({ example: '💆' })
  icon?: string;

  @ApiProperty({ example: 1715000000000 })
  createdAt: number;

  @ApiPropertyOptional({ example: 1715086399999 })
  updatedAt?: number;
}

/**
 * 营销产品分类列表响应
 */
export class MarketingProductCategoriesResponseDto {
  @ApiProperty({ type: () => MarketingProductCategoryDto })
  items: MarketingProductCategoryDto[];
}

/**
 * 营销产品详情响应 DTO
 */
export class MarketingProductDto {
  @ApiProperty({ example: '1' })
  id: string;

  @ApiProperty({ example: '推拿 3 人套餐' })
  name: string;

  @ApiProperty({ example: '1' })
  categoryId: string;

  @ApiProperty({ example: '推拿按摩' })
  categoryName: string;

  @ApiProperty({ example: 29800, description: '售价，单位：分' })
  price: number;

  @ApiPropertyOptional({ example: 39900, description: '划线价/原价，单位：分' })
  originalPrice?: number;

  @ApiPropertyOptional({
    example: 15000,
    description: '成本价，单位：分（用于商品利润统计）',
  })
  costPrice?: number;

  @ApiPropertyOptional({
    example: 'https://cdn.example.com/products/product.jpg',
  })
  image?: string;

  @ApiPropertyOptional({ example: '服务内容', description: '产品描述标题' })
  descriptionTitle?: string;

  @ApiPropertyOptional({ example: '专业推拿师一对一服务' })
  description?: string;

  @ApiProperty({ example: 20, description: '库存数量' })
  stock: number;

  @ApiPropertyOptional({ example: 60 })
  durationMinutes?: number;

  @ApiPropertyOptional({ example: 3 })
  personCount?: number;

  @ApiPropertyOptional({ example: '次', description: '库存单位' })
  unit?: string;

  @ApiProperty({ example: 'service', description: '商品类型：service/voucher' })
  type: MarketingProductTypeValue;

  @ApiProperty({
    example: 'scan_ordering',
    enum: ['space', 'scan_ordering'],
    description:
      '券用途：space=空间/非餐饮团购券，scan_ordering=餐饮扫码点餐固定套餐券',
  })
  usage: VoucherUsageValue;

  @ApiProperty({
    example: 1,
    description: '当前套餐模板版本（0 表示未配置固定套餐）',
  })
  packageVersion: number;

  @ApiProperty({
    example: 128,
    description: '每份套餐菜品原价合计（元，后端按当前版本快照计算）',
  })
  packageOriginalAmount: number;

  @ApiProperty({
    type: [MarketingProductPackageItemDto],
    description: '当前套餐模板明细（非套餐商品为空数组）',
  })
  packageItems: MarketingProductPackageItemDto[];

  @ApiProperty({
    example: 'none',
    enum: ['none', 'space_fixed', 'catering_fixed'],
    description:
      '套餐类型（服务端由权威数据派生）：none=普通券 / space_fixed=空间套餐 / catering_fixed=餐饮固定套餐',
  })
  packageKind: 'none' | 'space_fixed' | 'catering_fixed';

  @ApiPropertyOptional({
    type: MarketingProductSpacePackageDto,
    description: '当前空间套餐模板快照（仅 packageKind=space_fixed 返回）',
  })
  spacePackage?: MarketingProductSpacePackageDto;

  @ApiPropertyOptional({ example: 7, description: '团购券有效天数' })
  validDays?: number;

  @ApiPropertyOptional({
    example: 'items',
    description:
      '开台计费方式：items=纯消费 timed=纯计时 mixed=混合 countdown=倒计时',
  })
  billingMode?: MarketingProductBillingModeValue;

  @ApiPropertyOptional({ example: 40, description: '计时单价，单位：元' })
  hourlyRate?: number;

  @ApiPropertyOptional({ example: 60, description: '预设时长，单位：分钟' })
  countdownMinutes?: number;

  @ApiPropertyOptional({ example: 20, description: '台位费，单位：元' })
  countdownPrice?: number;

  @ApiPropertyOptional({ example: true, description: '到时自动结账' })
  autoCheckout?: boolean;

  @ApiProperty({
    example: true,
    description:
      '是否在 C 端商品卡片展示「限时团购」标签（type=voucher 时生效，默认展示）',
  })
  showGroupBuyTag: boolean;

  @ApiProperty({ example: true })
  isActive: boolean;

  @ApiProperty({ example: 1715000000000 })
  createdAt: number;

  @ApiPropertyOptional({ example: 1715086399999 })
  updatedAt?: number;
}

/**
 * 营销产品列表响应
 *
 * 分页字段与营销域其余列表（顾客 / 充值 / 消费 / 活动）保持一致口径：
 * `totalPages` 由 `buildMarketingPaginationMeta` 统一产出，前端据此推算 hasMore，
 * 避免各端各自 `Math.ceil` 造成边界口径漂移。
 */
export class MarketingProductsResponseDto {
  @ApiProperty({ type: () => MarketingProductDto })
  items: MarketingProductDto[];

  @ApiProperty({ example: 1, description: '总数' })
  total: number;

  @ApiProperty({ example: 1, description: '当前页码' })
  page: number;

  @ApiProperty({ example: 20, description: '每页数量' })
  pageSize: number;

  @ApiProperty({ example: 1, description: '总页数，至少为 1' })
  totalPages: number;
}
