// 纯利宝团购券订单：套餐与空间套餐冻结快照 DTO
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString } from 'class-validator';
import type { SpacePackagePolicyValue } from '../../../purely-profit/marketing/marketing-space-package.constants';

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
