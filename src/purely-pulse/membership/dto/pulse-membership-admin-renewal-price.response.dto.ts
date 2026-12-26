import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsArray,
  IsBoolean,
  IsOptional,
  IsString,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import type { PulseMembershipPlanId } from '../membership.types';

/**
 * 单个档位的续费价现状（管理端「调整续费价格」弹窗的一行）。
 *
 * 所有金额都是**后端算好的展示字符串（单位：元）**。前端只负责渲染，
 * 不做任何乘除或分转元，以保证「运营看到的价 = 门店端展示的价 = 实际扣款」。
 */
export class PulseAdminRenewalPriceItemResponseDto {
  @IsString({ message: '套餐档位必须是字符串' })
  @ApiProperty({ example: 'yearly', description: '套餐档位' })
  planId: PulseMembershipPlanId;

  @IsString({ message: '套餐名称必须是字符串' })
  @ApiProperty({ example: '年度会员', description: '套餐名称' })
  planName: string;

  @IsString({ message: '配置价展示值必须是字符串' })
  @ApiProperty({
    example: '469',
    description: '当前配置价（该档位的标准价，含子账号权益与否都以此为准）',
  })
  configPriceDisplay: string;

  @IsOptional()
  @IsString({ message: '议定价展示值必须是字符串或空' })
  @ApiPropertyOptional({
    example: '350',
    description:
      '本门店该档位议定的基础价（入库原值）；null = 未议定，续费按配置价走。' +
      '定价基数为 max(配置价, 议定价)，低于配置价时不再生效；' +
      '年 / AGES会员档位的子账号加价仍然叠加',
    nullable: true,
  })
  overridePriceDisplay: string | null;

  @IsString({ message: '子账号加价展示值必须是字符串' })
  @ApiProperty({
    example: '100',
    description: '计入定价的子账号加价；月 / 季档位恒为 0',
  })
  subAccountAmountDisplay: string;

  @IsString({ message: '续费价展示值必须是字符串' })
  @ApiProperty({
    example: '450',
    description: '★ 最终续费价 = max(配置价, 议定价) + 子账号加价',
  })
  renewalPriceDisplay: string;

  @IsBoolean({ message: '是否可编辑必须是布尔值' })
  @ApiProperty({
    example: true,
    description:
      '是否允许编辑。含子账号权益的门店，月 / 季档位在门店端不展示，' +
      '改了也不会生效，因此为 false',
  })
  editable: boolean;

  @IsOptional()
  @IsString({ message: '不可编辑原因必须是字符串或空' })
  @ApiPropertyOptional({
    example:
      '该门店含子账号权益，门店端只展示年 / AGES会员档位，月 / 季改价不会生效',
    description: '不可编辑时的原因文案，可直接展示给运营；可编辑时为 null',
    nullable: true,
  })
  editableReason: string | null;
}

/**
 * GET / PATCH /pulse/membership/admin/members/:id/renewal-price
 * 调整续费价格 —— 响应
 */
export class PulseAdminRenewalPriceResponseDto {
  @IsArray({ message: '续费价列表必须是数组' })
  @ValidateNested({ each: true })
  @Type(() => PulseAdminRenewalPriceItemResponseDto)
  @ApiProperty({
    type: [PulseAdminRenewalPriceItemResponseDto],
    description:
      '各档位的续费价现状，顺序与套餐目录一致（月 / 季 / 年 / AGES会员）',
  })
  items: PulseAdminRenewalPriceItemResponseDto[];
}
