// C 端商品套餐展示快照 DTO：空间套餐（空间规则 + 内容明细）与餐饮固定套餐明细
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString } from 'class-validator';
import type { SpacePackagePolicyValue } from '../../../purely-profit/marketing/marketing-space-package.constants';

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
  @IsOptional()
  @IsString({ message: 'productId 必须是字符串' })
  productId?: string;

  @ApiProperty({ example: '嘉士伯', description: '商品/服务名称快照' })
  productName: string;

  @ApiPropertyOptional({ example: '瓶' })
  @IsOptional()
  @IsString({ message: '单位必须是字符串' })
  unit?: string;

  @ApiPropertyOptional({ example: '啤酒' })
  @IsOptional()
  @IsString({ message: '分类名称必须是字符串' })
  categoryName?: string;

  @ApiPropertyOptional({ description: '商品图片快照' })
  @IsOptional()
  @IsString({ message: '商品图片必须是字符串' })
  imageUrl?: string;

  @ApiPropertyOptional({
    example: '',
    description: '规范化规格签名（规格选项 ID 升序逗号拼接；无规格为空串）',
  })
  @IsOptional()
  @IsString({ message: '规格签名必须是字符串' })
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
  @IsOptional()
  @IsString({ message: '使用说明必须是字符串' })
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
  @IsOptional()
  @IsString({ message: '规格组名称必须是字符串' })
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
  @IsOptional()
  @IsString({ message: '分类名称必须是字符串' })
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
