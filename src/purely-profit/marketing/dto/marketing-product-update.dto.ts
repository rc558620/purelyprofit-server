import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDefined,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsPositive,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { MARKETING_PACKAGE_MAX_ITEMS } from '../marketing-package.constants';
import { MarketingProductPackageItemInputDto } from './marketing-product-package.dto';
import { MarketingProductSpacePackageInputDto } from './marketing-product-space-package.dto';
import {
  MARKETING_PRODUCT_BILLING_MODE_VALUES,
  MARKETING_PRODUCT_MAX_DURATION_MINUTES,
  MARKETING_PRODUCT_TYPE_VALUES,
  type MarketingProductBillingModeValue,
  type MarketingProductTypeValue,
} from '../marketing.utils';
import {
  MARKETING_PRODUCT_IMAGE_MAX_LENGTH,
  transformNullableInt,
  transformNullableYuan,
  transformRawBoolean,
  trimString,
} from './marketing-product-transforms';
/**
 * 更新营销产品参数
 */
export class UpdateMarketingProductDto {
  @ApiPropertyOptional({ example: '推拿 3 人套餐', description: '产品名称' })
  @IsOptional()
  @IsString({ message: '产品名称必须是字符串' })
  @Transform(trimString)
  @MinLength(1, { message: '产品名称不能为空' })
  @MaxLength(30, { message: '产品名称最长 30 个字符' })
  name?: string;

  @ApiPropertyOptional({ example: 1, description: '分类 ID' })
  @IsOptional()
  @Transform(transformNullableInt)
  @Min(1, { message: '分类 ID 必须大于等于 1' })
  categoryId?: number | null;

  @ApiPropertyOptional({
    example: 298,
    description: '售价，单位：元（后端自动转为分存储）',
  })
  @IsOptional()
  @IsNumber(
    { allowNaN: false, allowInfinity: false },
    { message: '售价必须是数字' },
  )
  @Transform(transformNullableYuan)
  @IsPositive({ message: '售价必须大于 0' })
  price?: number | null;

  @ApiPropertyOptional({
    example: 399,
    description: '划线价/原价，单位：元；空字符串或 null 表示清空',
  })
  @IsOptional()
  @IsNumber(
    { allowNaN: false, allowInfinity: false },
    { message: '划线价必须是数字' },
  )
  @Transform(transformNullableYuan)
  @IsPositive({ message: '划线价必须大于 0' })
  originalPrice?: number | null;

  @ApiPropertyOptional({
    example: 150,
    description:
      '成本价，单位：元；用于商品利润统计（售价-成本价），空字符串或 null 表示清空',
  })
  @IsOptional()
  @IsNumber(
    { allowNaN: false, allowInfinity: false },
    { message: '成本价必须是数字' },
  )
  @Transform(transformNullableYuan)
  @IsPositive({ message: '成本价必须大于 0' })
  costPrice?: number | null;

  @ApiPropertyOptional({
    example: 'https://cdn.example.com/products/product.jpg',
    description: '产品封面图（空字符串表示清空）',
  })
  @IsOptional()
  @IsString({ message: '产品封面图必须是字符串' })
  @MaxLength(MARKETING_PRODUCT_IMAGE_MAX_LENGTH, {
    message: `产品封面图最长 ${MARKETING_PRODUCT_IMAGE_MAX_LENGTH} 个字符`,
  })
  image?: string;

  @ApiPropertyOptional({
    example: '服务内容',
    description: '产品描述标题（空字符串表示清空）',
  })
  @IsOptional()
  @IsString({ message: '产品描述标题必须是字符串' })
  @MaxLength(20, { message: '产品描述标题最长 20 个字符' })
  descriptionTitle?: string;

  @ApiPropertyOptional({
    example: '专业推拿师一对一服务',
    description: '产品描述（空字符串表示清空）',
  })
  @IsOptional()
  @IsString({ message: '产品描述必须是字符串' })
  @MaxLength(200, { message: '产品描述最长 200 个字符' })
  description?: string;

  @ApiPropertyOptional({ example: 20, description: '库存数量' })
  @IsOptional()
  @Transform(transformNullableInt)
  @Min(0, { message: '库存必须大于等于 0' })
  stock?: number | null;

  @ApiPropertyOptional({
    example: 20,
    description:
      '库存编辑前的原值（用于条件更新，避免覆盖同期购券/销售的库存扣减）；仅库存有变更时随 stock 传入',
  })
  @IsOptional()
  @Transform(transformNullableInt)
  @Min(0, { message: '库存原值必须大于等于 0' })
  stockBase?: number;

  @ApiPropertyOptional({
    example: 1,
    description:
      '编辑前的套餐模板版本号（用于条件更新，避免旧表单覆盖其他店员已保存的售价与套餐）；餐饮商品编辑时随改动字段传入',
  })
  @IsOptional()
  @Transform(transformNullableInt)
  @Min(0, { message: '套餐基准版本必须大于等于 0' })
  packageVersionBase?: number;

  @ApiPropertyOptional({
    example: 60,
    description: '服务时长（分钟）；空字符串或 null 表示清空',
    nullable: true,
  })
  @IsOptional()
  @Transform(transformNullableInt)
  @Min(1, { message: '服务时长必须大于 0' })
  @Max(MARKETING_PRODUCT_MAX_DURATION_MINUTES, {
    message: `服务时长不能超过 ${MARKETING_PRODUCT_MAX_DURATION_MINUTES} 分钟`,
  })
  durationMinutes?: number | null;

  @ApiPropertyOptional({
    example: 3,
    description: '适用人数；空字符串或 null 表示清空',
    nullable: true,
  })
  @IsOptional()
  @Transform(transformNullableInt)
  @Min(1, { message: '适用人数必须大于 0' })
  personCount?: number | null;

  @ApiPropertyOptional({
    example: '次',
    description: '库存单位；空字符串表示清空',
  })
  @IsOptional()
  @IsString({ message: '单位必须是字符串' })
  @MaxLength(10, { message: '单位最长 10 个字符' })
  unit?: string | null;

  @ApiPropertyOptional({
    example: 'service',
    enum: MARKETING_PRODUCT_TYPE_VALUES,
    description: '商品类型：service=服务商品，voucher=团购券商品',
  })
  @IsOptional()
  @IsIn(MARKETING_PRODUCT_TYPE_VALUES, { message: '商品类型不合法' })
  type?: MarketingProductTypeValue;

  @ApiPropertyOptional({
    example: 7,
    description:
      '团购券有效天数；空字符串或 null 表示清空（type=voucher 时生效）',
    nullable: true,
  })
  @IsOptional()
  @Transform(transformNullableInt)
  @Min(1, { message: '团购券有效天数必须大于 0' })
  @Max(365, { message: '团购券有效天数最大 365' })
  validDays?: number | null;

  @ApiPropertyOptional({
    example: 'items',
    enum: MARKETING_PRODUCT_BILLING_MODE_VALUES,
    description:
      '开台计费方式（type=voucher 时生效）：items=纯消费 timed=纯计时 mixed=混合 countdown=倒计时',
  })
  @IsOptional()
  @IsIn(MARKETING_PRODUCT_BILLING_MODE_VALUES, { message: '计费方式不合法' })
  billingMode?: MarketingProductBillingModeValue;

  @ApiPropertyOptional({
    example: 40,
    description: '计时单价，单位：元（billingMode=timed/mixed 时生效）',
  })
  @ValidateIf(
    (o: UpdateMarketingProductDto) =>
      o.billingMode === 'timed' || o.billingMode === 'mixed',
  )
  @IsDefined({ message: '选择纯计时/混合计费时必须填写计时单价' })
  @Transform(transformNullableYuan)
  @IsNumber(
    { allowNaN: false, allowInfinity: false },
    { message: '计时单价必须是数字' },
  )
  @IsPositive({ message: '计时单价必须大于 0' })
  hourlyRate?: number | null;

  @ApiPropertyOptional({
    example: 60,
    description: '预设时长，单位：分钟（billingMode=countdown 时生效）',
  })
  @ValidateIf((o: UpdateMarketingProductDto) => o.billingMode === 'countdown')
  @IsDefined({ message: '选择倒计时计费时必须填写预设时长' })
  @Transform(transformNullableInt)
  @IsInt({ message: '预设时长必须是整数' })
  @Min(1, { message: '预设时长必须大于 0' })
  @Max(1440, { message: '预设时长不能超过 1440 分钟' })
  countdownMinutes?: number | null;

  @ApiPropertyOptional({
    example: 20,
    description: '台位费，单位：元（billingMode=countdown 时生效）',
  })
  @ValidateIf((o: UpdateMarketingProductDto) => o.billingMode === 'countdown')
  @IsDefined({ message: '选择倒计时计费时必须填写台位费' })
  @Transform(transformNullableYuan)
  @IsNumber(
    { allowNaN: false, allowInfinity: false },
    { message: '台位费必须是数字' },
  )
  @IsPositive({ message: '台位费必须大于 0' })
  countdownPrice?: number | null;

  @ApiPropertyOptional({
    example: true,
    description: '到时自动结账（billingMode=countdown 时生效）',
  })
  @IsOptional()
  autoCheckout?: boolean;

  @ApiPropertyOptional({
    example: true,
    description:
      '是否在 C 端商品卡片展示「限时团购」标签（type=voucher 时生效，默认展示）',
  })
  @Transform(transformRawBoolean)
  @ValidateIf((o: UpdateMarketingProductDto) => o.showGroupBuyTag !== undefined)
  @IsBoolean({ message: '限时团购标签开关必须是布尔值（true / false）' })
  showGroupBuyTag?: boolean;

  @ApiPropertyOptional({
    type: [MarketingProductPackageItemInputDto],
    description:
      '固定套餐内容（餐饮团购券使用；不传沿用当前版本，传空数组仅允许下架状态保存）',
  })
  @IsOptional()
  @IsArray({ message: '套餐内容必须是数组' })
  @ArrayMaxSize(MARKETING_PACKAGE_MAX_ITEMS, {
    message: `套餐明细最多 ${MARKETING_PACKAGE_MAX_ITEMS} 行`,
  })
  @ValidateNested({ each: true })
  @Type(() => MarketingProductPackageItemInputDto)
  packageItems?: MarketingProductPackageItemInputDto[];

  @ApiPropertyOptional({
    type: MarketingProductSpacePackageInputDto,
    description:
      '非餐饮空间套餐配置（商品+服务行、空间规则、适用空间类型、使用说明）；与餐饮 packageItems 互斥',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => MarketingProductSpacePackageInputDto)
  spacePackage?: MarketingProductSpacePackageInputDto;

  @ApiPropertyOptional({
    example: true,
    description:
      '非餐饮空间套餐转回普通团购券：清空当前套餐版本绑定（历史版本保留用于已售券追溯）',
  })
  @Transform(transformRawBoolean)
  @ValidateIf(
    (o: UpdateMarketingProductDto) => o.clearSpacePackage !== undefined,
  )
  @IsBoolean({ message: '清空空间套餐标记必须是布尔值（true / false）' })
  clearSpacePackage?: boolean;
}
