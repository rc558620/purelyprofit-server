import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { transformOptionalKeyword } from '../../../stores/dto/store-response.dto';
import { VoucherOrderTimePreset } from '../../voucher-orders/dto/voucher-order-management.dto';

/** 自助订单列表筛选：posted=已入账待随房结（settledAt 为空），settled=已随房结账 */
export enum SelfOrderListFilter {
  ALL = 'all',
  POSTED = 'posted',
  SETTLED = 'settled',
}

export { VoucherOrderTimePreset as SelfOrderTimePreset };

/** 商家端自助订单分页查询参数（仅返回已支付已入账订单） */
export class QueryProfitSelfOrdersDto {
  @ApiPropertyOptional({
    description:
      '入账进度筛选：all（全部）/ posted（已入账）/ settled（已结账），默认 all',
    enum: SelfOrderListFilter,
    default: SelfOrderListFilter.ALL,
  })
  @IsOptional()
  @IsEnum(SelfOrderListFilter, { message: '状态筛选不正确' })
  status?: SelfOrderListFilter;

  @ApiPropertyOptional({
    description: '搜索关键词：匹配订单号或商品名称',
    example: '矿泉水',
  })
  @IsOptional()
  @Transform(transformOptionalKeyword)
  @IsString({ message: '搜索关键词必须是字符串' })
  @MaxLength(80, { message: '搜索关键词过长' })
  keyword?: string;

  @ApiPropertyOptional({
    description: '时间范围预设：today/7d/30d；与 date 互斥，默认 today',
    enum: VoucherOrderTimePreset,
    default: VoucherOrderTimePreset.TODAY,
  })
  @IsOptional()
  @IsEnum(VoucherOrderTimePreset, { message: '时间范围不正确' })
  preset?: VoucherOrderTimePreset;

  @ApiPropertyOptional({
    description: '指定日期 YYYY-MM-DD；传入后优先按该日期过滤',
    example: '2026-12-28',
  })
  @IsOptional()
  @IsString({ message: '日期必须是字符串' })
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: '日期格式必须为 YYYY-MM-DD' })
  date?: string;

  @ApiPropertyOptional({ description: '分页大小，默认 20', example: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'limit 必须是整数' })
  @Min(1, { message: 'limit 最小为 1' })
  @Max(100, { message: 'limit 最大为 100' })
  limit?: number;

  @ApiPropertyOptional({ description: '分页偏移，默认 0', example: 0 })
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'offset 必须是整数' })
  @Min(0, { message: 'offset 最小为 0' })
  offset?: number;
}

export class SelfOrderManageGoodsItemDto {
  @ApiProperty({ description: '订单行 ID' })
  id!: number;
  @ApiProperty({ description: '商品 ID 快照' })
  productId!: string;
  @ApiProperty({ description: '商品名称快照' })
  productName!: string;
  @ApiProperty({ description: '商品分类快照', nullable: true })
  categoryName!: string | null;
  @ApiProperty({ description: '商品图片 URL 快照', nullable: true })
  imageUrl!: string | null;
  @ApiProperty({ description: '规格名称列表', type: [String] })
  specNames!: string[];
  @ApiProperty({ description: '销售单价（分）' })
  salePrice!: number;
  @ApiProperty({ description: '数量' })
  quantity!: number;
  @ApiProperty({ description: '行小计金额（分）' })
  lineTotalAmount!: number;
}

/** 商家端自助订单列表项：纯只读展示，settledAt 为 null 表示已入账、非空表示已随房结账 */
export class SelfOrderManageItemDto {
  @ApiProperty({ description: '订单 ID' })
  id!: number;
  @ApiProperty({ description: '订单号' })
  orderNo!: string;
  @ApiProperty({ description: '门店 ID' })
  storeId!: number;
  @ApiProperty({ description: '空间会话 ID' })
  sessionId!: number;
  @ApiProperty({ description: '空间 ID' })
  spaceId!: number;
  @ApiProperty({ description: '空间位置标签' })
  spaceName!: string;
  @ApiProperty({
    description: '随房结账时间 ISO；null=已入账，非空=已结账',
    nullable: true,
  })
  settledAt!: string | null;
  @ApiProperty({ description: '商品合计（分）' })
  itemTotalAmount!: number;
  @ApiProperty({ description: '应付金额（分）' })
  payableAmount!: number;
  @ApiProperty({ description: '备注', nullable: true })
  remark!: string | null;
  @ApiProperty({ description: '下单时间 ISO' })
  createdAt!: string;
  @ApiProperty({ type: [SelfOrderManageGoodsItemDto] })
  items!: SelfOrderManageGoodsItemDto[];
}

export class ProfitSelfOrderListResponseDto {
  @ApiProperty({ type: [SelfOrderManageItemDto] })
  items!: SelfOrderManageItemDto[];
  @ApiProperty({ description: '筛选条件下总条数' })
  total!: number;
  @ApiProperty({
    description: '游标（本接口使用 offset 分页，固定为 null）',
    nullable: true,
  })
  nextCursor!: string | null;
  @ApiProperty({ description: '是否还有下一页' })
  hasMore!: boolean;
}
