// 营销商品固定套餐的输入/输出契约（餐饮团购券专用）
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsInt,
  IsOptional,
  Max,
  Min,
} from 'class-validator';
import {
  MARKETING_PACKAGE_MAX_QUANTITY,
  MARKETING_PACKAGE_MAX_SPEC_OPTIONS,
} from '../marketing-package.constants';
import { transformNullableInt } from './marketing-product-transforms';

/** 固定套餐行入参：菜单菜品 + 规范化规格组合 + 每份数量 + 排序 */
export class MarketingProductPackageItemInputDto {
  @ApiProperty({ example: 12, description: '扫码点餐菜单商品 ID' })
  @Transform(transformNullableInt)
  @IsInt({ message: '套餐菜品必须是整数 ID' })
  @Min(1, { message: '套餐菜品 ID 不合法' })
  menuProductId: number;

  @ApiPropertyOptional({
    type: [Number],
    example: [11, 23],
    description: '已选规格选项 ID 列表（无规格不传，服务端会规范化排序去重）',
  })
  @IsOptional()
  @IsArray({ message: '套餐规格选项必须是数组' })
  @ArrayMaxSize(MARKETING_PACKAGE_MAX_SPEC_OPTIONS, {
    message: `单行套餐规格选项最多 ${MARKETING_PACKAGE_MAX_SPEC_OPTIONS} 个`,
  })
  @Type(() => Number)
  @IsInt({ each: true, message: '套餐规格选项 ID 必须是整数' })
  @Min(1, { each: true, message: '套餐规格选项 ID 不合法' })
  specOptionIds?: number[];

  @ApiProperty({ example: 2, description: '每份套餐中该菜品数量' })
  @Transform(transformNullableInt)
  @IsInt({ message: '套餐菜品数量必须是整数' })
  @Min(1, { message: '套餐菜品数量必须大于 0' })
  @Max(MARKETING_PACKAGE_MAX_QUANTITY, {
    message: `套餐菜品数量不能超过 ${MARKETING_PACKAGE_MAX_QUANTITY}`,
  })
  quantity: number;

  @ApiPropertyOptional({
    example: 0,
    description: '套餐明细排序值；不传按提交顺序',
  })
  @IsOptional()
  @Transform(transformNullableInt)
  @IsInt({ message: '套餐明细排序值必须是整数' })
  @Min(0, { message: '套餐明细排序值不能小于 0' })
  sortOrder?: number;
}

/** 固定套餐行规格响应 */
export class MarketingProductPackageItemSpecDto {
  @ApiProperty({ example: '11', description: '规格选项 ID' })
  specOptionId: string;

  @ApiProperty({ example: '大份', description: '规格选项名称快照' })
  name: string;

  @ApiPropertyOptional({ example: '份量', description: '规格组名称快照' })
  groupName?: string;

  @ApiProperty({ example: 2, description: '规格加价（元）' })
  extraPrice: number;

  @ApiProperty({ example: 0, description: '排序值' })
  sortOrder: number;
}

/** 固定套餐行响应：金额由后端按当前版本快照计算（单位：元） */
export class MarketingProductPackageItemDto {
  @ApiProperty({ example: '12', description: '菜单商品 ID 快照' })
  menuProductId: string;

  @ApiProperty({ example: '招牌牛肉面', description: '菜品名称快照' })
  menuProductName: string;

  @ApiPropertyOptional({ description: '菜品图片快照' })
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
    description: '规格名称快照列表（与 specOptionIds 顺序一致）',
  })
  specNames: string[];

  @ApiProperty({
    type: [MarketingProductPackageItemSpecDto],
    description: '规格明细快照',
  })
  specs: MarketingProductPackageItemSpecDto[];

  @ApiProperty({ example: 2, description: '每份套餐中该菜品数量' })
  quantity: number;

  @ApiProperty({ example: 22, description: '单份菜品原价快照（元）' })
  unitPrice: number;

  @ApiProperty({
    example: 44,
    description: '行原价快照（元 = unitPrice × quantity）',
  })
  lineAmount: number;

  @ApiProperty({ example: 0, description: '排序值' })
  sortOrder: number;
}
