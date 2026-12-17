// 商家端团购券订单管理 DTO：列表查询 / 列表项 / 语音开关更新（全部金额单位分为后端权威）
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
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

/** 团购券订单状态筛选（all=全部；其余与订单状态枚举一致） */
export enum VoucherOrderStatusFilter {
  ALL = 'all',
  PENDING = 'pending',
  USED = 'used',
  REFUNDED = 'refunded',
  EXPIRED = 'expired',
}

/** 时间范围预设（与交班记录弹窗口径一致） */
export enum VoucherOrderTimePreset {
  TODAY = 'today',
  DAYS_7 = '7d',
  DAYS_30 = '30d',
}

/** 商家端团购券订单分页查询参数 */
export class QueryVoucherOrdersDto {
  @ApiPropertyOptional({
    description: '状态筛选：all/pending/used/refunded/expired，默认 all',
    enum: VoucherOrderStatusFilter,
    example: VoucherOrderStatusFilter.PENDING,
  })
  @IsOptional()
  @IsEnum(VoucherOrderStatusFilter, { message: '状态筛选不正确' })
  status?: VoucherOrderStatusFilter;

  @ApiPropertyOptional({
    description: '搜索关键词：匹配订单号、买家姓名、券码',
    example: '泡澡',
  })
  @IsOptional()
  @Transform(transformOptionalKeyword)
  @IsString({ message: '搜索关键词必须是字符串' })
  keyword?: string;

  @ApiPropertyOptional({
    description: '时间范围预设：today/7d/30d；与 date 互斥，默认 today',
    enum: VoucherOrderTimePreset,
    example: VoucherOrderTimePreset.TODAY,
  })
  @IsOptional()
  @IsEnum(VoucherOrderTimePreset, { message: '时间范围不正确' })
  preset?: VoucherOrderTimePreset;

  @ApiPropertyOptional({
    description: '指定日期，格式 YYYY-MM-DD；传入后优先按该日期过滤',
    example: '2026-08-12',
  })
  @IsOptional()
  @IsString({ message: '日期必须是字符串' })
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: '日期格式必须为 YYYY-MM-DD' })
  date?: string;

  @ApiPropertyOptional({ description: '分页大小，默认 20', example: 20 })
  @IsOptional()
  @IsInt({ message: 'limit 必须是整数' })
  @Min(1, { message: 'limit 最小为 1' })
  @Max(100, { message: 'limit 最大为 100' })
  limit?: number;

  @ApiPropertyOptional({ description: '分页偏移，默认 0', example: 0 })
  @IsOptional()
  @IsInt({ message: 'offset 必须是整数' })
  @Min(0, { message: 'offset 最小为 0' })
  offset?: number;

  @ApiPropertyOptional({
    description:
      '分页游标：上一页响应中的 nextCursor 值，原样回传即可；不传表示第一页。' +
      '传入时优先于 offset（兼容期保留 offset 走旧路径）',
    example: 'v1:eyJrZXlzIjpbMTc2MzIyNTYwMDAwMF0sImlkIjo0Mn0',
  })
  @IsOptional()
  @IsString({ message: 'cursor 必须是字符串' })
  @MaxLength(256, { message: 'cursor 长度不合法' })
  cursor?: string;
}

/** 餐饮固定套餐明细规格快照（仅展示） */
export class VoucherOrderPackageItemSpecDto {
  /** 规格选项 ID 快照 */
  @ApiProperty({ description: '规格选项 ID 快照' })
  specOptionId!: number;

  /** 规格组名称快照 */
  @ApiProperty({ description: '规格组名称快照', nullable: true })
  specGroupName!: string | null;

  /** 规格选项名称快照 */
  @ApiProperty({ description: '规格选项名称快照' })
  specOptionName!: string;

  /** 规格加价（分） */
  @ApiProperty({ description: '规格加价（分）' })
  extraPriceFen!: number;
}

/** 餐饮固定套餐明细快照（每份数量与购买份数分开，总量由后端计算） */
export class VoucherOrderPackageItemDto {
  /** 明细行 ID（快照行主键） */
  @ApiProperty({ description: '明细行 ID' })
  id!: number;

  /** 菜品名称快照 */
  @ApiProperty({ description: '菜品名称快照' })
  menuProductName!: string;

  /** 菜品分类名称快照 */
  @ApiProperty({ description: '菜品分类名称快照', nullable: true })
  categoryName!: string | null;

  /** 菜品图片快照 */
  @ApiProperty({ description: '菜品图片快照', nullable: true })
  imageUrl!: string | null;

  /** 每份套餐数量（单份口径） */
  @ApiProperty({ description: '每份套餐数量（单份口径）' })
  quantityPerPack!: number;

  /** 购买份数 */
  @ApiProperty({ description: '购买份数' })
  purchaseQuantity!: number;

  /** 展开总量（每份数量 × 购买份数，后端计算） */
  @ApiProperty({ description: '展开总量（每份数量 × 购买份数）' })
  totalQuantity!: number;

  /** 单份原价（分） */
  @ApiProperty({ description: '单份原价（分）' })
  unitOriginalPriceFen!: number;

  /** 行原价合计（分） */
  @ApiProperty({ description: '行原价合计（分）' })
  lineOriginalAmountFen!: number;

  /** 固定规格快照 */
  @ApiProperty({ type: [VoucherOrderPackageItemSpecDto] })
  specs!: VoucherOrderPackageItemSpecDto[];
}

/** 商家端团购券订单列表项 */
export class VoucherOrderListItemDto {
  /** 业务订单号 */
  @ApiProperty({ description: '业务订单号' })
  orderNo!: string;

  /** 团购券码 */
  @ApiProperty({ description: '团购券码' })
  voucherCode!: string | null;

  /** 顾客姓名快照 */
  @ApiProperty({ description: '顾客姓名' })
  guestName!: string | null;

  /** 客人电话快照 */
  @ApiProperty({ description: '客人电话' })
  guestPhone!: string | null;

  /** 商品分类名快照（如小包/中包） */
  @ApiProperty({ description: '商品分类名（团购券类型）' })
  categoryName!: string | null;

  /** 商品名称快照 */
  @ApiProperty({ description: '商品名称' })
  productName!: string;

  /** 商品图片 URL（取营销商品当前图，商品删除后为 null） */
  @ApiProperty({ description: '商品图片 URL（商品删除后为 null）' })
  productImage!: string | null;

  /** 购买数量 */
  @ApiProperty({ description: '购买数量' })
  quantity!: number;

  /** 下单备注（顾客购买时填写，可为空） */
  @ApiProperty({ description: '下单备注（顾客购买时填写，可为空）' })
  remark!: string | null;

  /** 实付金额（分，后端权威） */
  @ApiProperty({ description: '实付金额（分）' })
  paidAmountFen!: number;

  /** 订单状态：pending/used/refunded/expired */
  @ApiProperty({ description: '订单状态：pending/used/refunded/expired' })
  status!: 'pending' | 'used' | 'refunded' | 'expired';

  /** 券用途：space=空间/非餐饮券，scan_ordering=餐饮扫码点餐固定套餐券 */
  @ApiProperty({
    description:
      '券用途：space=空间/非餐饮券，scan_ordering=餐饮扫码点餐固定套餐券',
    enum: ['space', 'scan_ordering'],
  })
  usage!: 'space' | 'scan_ordering';

  /** 餐饮套餐名称快照（非餐饮/历史券为 null） */
  @ApiProperty({ description: '餐饮套餐名称快照', nullable: true })
  packageName!: string | null;

  /** 餐饮固定套餐明细快照（非餐饮/历史券为空数组） */
  @ApiProperty({ type: [VoucherOrderPackageItemDto] })
  packageItems!: VoucherOrderPackageItemDto[];

  /** 绑定的餐饮扫码点餐单 ID（与空间会话互斥） */
  @ApiProperty({ description: '绑定的餐饮扫码点餐单 ID', nullable: true })
  usedScanOrderId!: number | null;

  /** 关联的餐饮扫码点餐单号（未核销绑定为 null） */
  @ApiProperty({ description: '关联的餐饮扫码点餐单号', nullable: true })
  usedScanOrderNo!: string | null;

  /** 餐饮核销时间 ISO（未核销为 null） */
  @ApiProperty({
    description: '餐饮核销时间 ISO（未核销为 null）',
    nullable: true,
  })
  usedAt!: string | null;

  /** 餐饮核销操作员姓名快照 */
  @ApiProperty({ description: '餐饮核销操作员姓名', nullable: true })
  usedByStaffName!: string | null;

  /** 绑定的空间会话 ID（used 且为空 = 已核销未开台，商家仍可拒绝/开台） */
  @ApiProperty({
    description: '绑定的空间会话 ID（used 且为空 = 已核销未开台）',
  })
  usedSessionId!: number | null;

  /** 下单时间 ISO */
  @ApiProperty({ description: '下单时间 ISO' })
  createdAt!: string;

  /** 有效期截止时间 ISO（无有效期为 null） */
  @ApiProperty({
    description: '有效期截止时间 ISO（无有效期为 null）',
    nullable: true,
  })
  expiresAt!: string | null;

  /** 确认时间 ISO（未确认为 null） */
  @ApiProperty({ description: '确认时间 ISO（未确认为 null）' })
  confirmedAt!: string | null;

  /** 用户端核销时间 ISO（用户主动核销时非空） */
  @ApiProperty({ description: '用户端核销时间 ISO（用户主动核销时非空）' })
  verifyAt!: string | null;

  /** 确认操作员姓名快照（未确认为 null） */
  @ApiProperty({ description: '确认操作员姓名（未确认为 null）' })
  confirmedByStaffName!: string | null;

  /** 确认操作员角色快照（owner=主账号/manager=店长/staff=收银员，未确认为 null） */
  @ApiProperty({
    description:
      '确认操作员角色（owner=主账号/manager=店长/staff=收银员，未确认为 null）',
    enum: ['owner', 'manager', 'staff'],
  })
  confirmedByStaffRole!: 'owner' | 'manager' | 'staff' | null;

  /** 拒绝时间 ISO（未拒绝为 null） */
  @ApiProperty({ description: '拒绝时间 ISO（未拒绝为 null）' })
  rejectedAt!: string | null;

  /** 退款时间 ISO（用户主动退款时非空） */
  @ApiProperty({ description: '退款时间 ISO（用户主动退款时非空）' })
  refundAt!: string | null;

  /** 拒绝操作员姓名快照（未拒绝为 null） */
  @ApiProperty({ description: '拒绝操作员姓名（未拒绝为 null）' })
  rejectedByStaffName!: string | null;

  /** 拒绝操作员角色快照（owner=主账号/manager=店长/staff=收银员，未拒绝为 null） */
  @ApiProperty({
    description:
      '拒绝操作员角色（owner=主账号/manager=店长/staff=收银员，未拒绝为 null）',
    enum: ['owner', 'manager', 'staff'],
  })
  rejectedByStaffRole!: 'owner' | 'manager' | 'staff' | null;

  /**
   * 退款处理中：退款已发起但渠道尚未回终态。
   *
   * 此时 status 仍是 pending，但券已被退款占位锁定（不可核销/开台），
   * 前端据此展示「退款处理中」并禁用确认/拒绝。
   */
  @ApiProperty({ description: '退款处理中（渠道未回终态）' })
  refunding!: boolean;
}

/** 商家端团购券订单分页列表响应 */
export class VoucherOrderListResponseDto {
  /** 列表项 */
  @ApiProperty({ type: [VoucherOrderListItemDto] })
  items!: VoucherOrderListItemDto[];

  /** 总数（同筛选条件下，全量口径：不含游标条件） */
  @ApiProperty({ description: '总数（同筛选条件下的全量口径）' })
  total!: number;

  /** 是否还有下一页（恒等于 nextCursor 非空，供只读 hasMore 的旧前端沿用） */
  @ApiProperty({ description: '是否还有下一页', example: false })
  hasMore!: boolean;

  /** 下一页游标：null 表示已到底；原样回传给下次请求的 cursor 参数 */
  @ApiProperty({
    description: '下一页游标，null 表示已到底',
    type: String,
    nullable: true,
  })
  nextCursor!: string | null;
}

/** 更新团购券新订单语音播报开关 */
export class UpdateVoucherOrderVoiceSettingsDto {
  @ApiPropertyOptional({ description: '新订单语音播报开关（默认关闭）' })
  @IsOptional()
  @IsBoolean({ message: 'voucherOrderVoiceEnabled 必须是布尔值' })
  voucherOrderVoiceEnabled?: boolean;
}

/** 团购券新订单语音播报开关响应 */
export class VoucherOrderVoiceSettingsDto {
  /** 新订单语音播报开关 */
  @ApiProperty({ description: '新订单语音播报开关' })
  voucherOrderVoiceEnabled!: boolean;
}
