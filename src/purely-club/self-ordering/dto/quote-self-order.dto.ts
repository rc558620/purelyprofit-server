import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsArray, IsInt, IsString, ValidateNested } from 'class-validator';

/** 本地购物车服务端计价行：规格选项 ID 已去重升序，金额单位均为分 */
export class QuoteSelfOrderLineDto {
  @ApiProperty({ description: '商品 ID（字符串形式）', example: '101' })
  @IsString({ message: '商品 ID 必须是字符串' })
  productId!: string;

  @ApiProperty({
    type: [Number],
    description: '已选规格选项 ID（去重升序），无规格时为 []',
  })
  @IsArray({ message: '规格选项 ID 列表必须是数组' })
  @IsInt({ each: true, message: '规格选项 ID 必须是整数' })
  specOptionIds!: number[];

  @ApiProperty({ type: [String], description: '规格名称列表' })
  @IsArray({ message: '规格名称列表必须是数组' })
  @IsString({ each: true, message: '规格名称必须是字符串' })
  specNames!: string[];

  @ApiProperty({ description: '购买数量（同商品同规格已合并）', example: 2 })
  @IsInt({ message: '购买数量必须是整数' })
  quantity!: number;

  @ApiProperty({ description: '销售单价（分）', example: 1000 })
  @IsInt({ message: '销售单价必须是整数（分）' })
  unitPriceAmount!: number;

  @ApiProperty({ description: '行小计金额（分）', example: 2000 })
  @IsInt({ message: '行小计金额必须是整数（分）' })
  lineTotalAmount!: number;
}

/** 本地购物车服务端计价响应：只算价不落单，应付等于商品合计 */
export class QuoteSelfOrderResponseDto {
  @ApiProperty({ description: '商品合计金额（分）', example: 2000 })
  @IsInt({ message: '商品合计金额必须是整数（分）' })
  itemTotalAmount!: number;

  @ApiProperty({ description: '应付金额（分）', example: 2000 })
  @IsInt({ message: '应付金额必须是整数（分）' })
  payableAmount!: number;

  @ApiProperty({
    type: [QuoteSelfOrderLineDto],
    description: '计价后的购物车商品行',
  })
  @IsArray({ message: '计价商品行必须是数组' })
  @ValidateNested({ each: true })
  @Type(() => QuoteSelfOrderLineDto)
  items!: QuoteSelfOrderLineDto[];
}
