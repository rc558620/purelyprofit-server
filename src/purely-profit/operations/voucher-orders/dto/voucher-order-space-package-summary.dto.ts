// 商家端券单列表：空间套餐摘要 DTO（金额分/时长分钟；列表只给摘要，完整快照见读券/详情）
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsString } from 'class-validator';

export class VoucherOrderSpacePackageSummaryLineDto {
  @ApiProperty({ example: 'goods', description: '行类型：goods / service' })
  @IsIn(['goods', 'service'])
  kind: 'goods' | 'service';

  @ApiProperty({ example: '百威啤酒', description: '商品或服务名称快照' })
  @IsString()
  productName: string;

  @ApiPropertyOptional({ example: '瓶', description: '单位快照' })
  unit: string | null;

  @ApiProperty({ example: 20, description: '每份套餐数量（单份口径）' })
  quantityPerPack: number;

  @ApiProperty({ example: 1, description: '购买份数' })
  purchaseQuantity: number;

  @ApiProperty({ example: 20, description: '展开总量 = 每份数量 × 购买份数' })
  totalQuantity: number;

  @ApiPropertyOptional({
    example: 30,
    description: '单次服务参考分钟（仅服务行）',
    nullable: true,
  })
  serviceMinutes: number | null;

  @ApiPropertyOptional({
    type: [String],
    description: '冻结规格名称快照（无规格不返回）',
  })
  specNames?: string[];
}

export class VoucherOrderSpacePackageSummaryDto {
  @ApiPropertyOptional({ example: 2, description: '购券冻结的套餐版本号' })
  version: number | null;

  @ApiPropertyOptional({
    example: 'waived',
    description:
      '空间规则：no_fee 不收空间费 / waived 本次免空间费 / included_minutes 含 N 分钟超时另计 / separately_timed 空间费另计',
    nullable: true,
  })
  spacePolicy: string | null;

  @ApiPropertyOptional({ example: '本次免空间费', nullable: true })
  spacePolicyLabel: string | null;

  @ApiPropertyOptional({
    example: '本次开台至结账免空间费',
    description: '空间费用规则说明',
    nullable: true,
  })
  feeDescription: string | null;

  @ApiPropertyOptional({ example: 180, nullable: true })
  includedMinutes: number | null;

  @ApiPropertyOptional({ example: 6000, nullable: true })
  hourlyRateFen: number | null;

  @ApiPropertyOptional({ example: 0, nullable: true })
  referenceSpacePriceFen: number | null;

  @ApiProperty({ type: [VoucherOrderSpacePackageSummaryLineDto] })
  lines: VoucherOrderSpacePackageSummaryLineDto[];
}
