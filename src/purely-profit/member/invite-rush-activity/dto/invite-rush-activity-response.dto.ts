import { Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  Min,
  ValidateNested,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class InviteRushActivityPeriodDto {
  @ApiProperty({
    example: 1798646400000,
    description:
      '活动开始时间（毫秒时间戳，2026-12-31 00:00:00 Asia/Shanghai）',
  })
  @IsInt({ message: 'startAt 必须是整数' })
  startAt: number;

  @ApiProperty({
    example: 1803916799000,
    description:
      '活动结束展示时间（毫秒时间戳，2027-03-01 23:59:59 Asia/Shanghai；统计含该秒全部毫秒）',
  })
  @IsInt({ message: 'endAt 必须是整数' })
  endAt: number;

  @ApiProperty({ example: 'Asia/Shanghai', description: '业务时区' })
  @IsString({ message: 'timezone 必须是字符串' })
  timezone: string;
}

export class InviteRushRankingEntryDto {
  @ApiProperty({ example: 'store-101', description: '榜单条目业务标识' })
  @IsString({ message: 'id 必须是字符串' })
  id: string;

  @ApiProperty({
    example: 1,
    description: '名次（从 1 开始连续编号，同金额按门店 ID 升序稳定排序）',
  })
  @IsInt({ message: 'rank 必须是整数' })
  @Min(1, { message: 'rank 最小为 1' })
  rank: number;

  @ApiProperty({
    example: '蜀香阁餐饮·张*店',
    description: '服务端已脱敏的参赛门店展示名（不返回完整联系人与手机号）',
  })
  @IsString({ message: 'displayName 必须是字符串' })
  displayName: string;

  @ApiProperty({
    example: 1860000,
    description: '活动期间该门店邀请的用户有效充值金额合计（权威单位：分）',
  })
  @IsInt({ message: 'rechargeAmountFen 必须是整数' })
  @Min(0, { message: 'rechargeAmountFen 不能为负数' })
  rechargeAmountFen: number;

  @ApiPropertyOptional({
    example: 3000,
    description: '对应名次的纯利豆奖励（仅前 3 名返回该字段）',
  })
  @IsOptional()
  @IsInt({ message: 'rewardBeans 必须是整数' })
  rewardBeans?: number;

  @ApiProperty({ example: false, description: '是否当前登录账号所属门店' })
  @IsBoolean({ message: 'isCurrentUser 必须是布尔值' })
  isCurrentUser: boolean;
}

export class InviteRushMyStatsDto {
  @ApiProperty({
    example: false,
    description: '是否已产生有效充值金额并进入榜单',
  })
  @IsBoolean({ message: 'isListed 必须是布尔值' })
  isListed: boolean;

  @ApiProperty({ example: 0, description: '我的当前名次；未上榜返回 0' })
  @IsInt({ message: 'rank 必须是整数' })
  @Min(0, { message: 'rank 不能为负数' })
  rank: number;

  @ApiProperty({ example: '示例餐饮·陈*店', description: '脱敏门店展示名' })
  @IsString({ message: 'displayName 必须是字符串' })
  displayName: string;

  @ApiProperty({
    example: 258000,
    description: '我的当前有效充值金额合计（单位：分；未上榜时也返回累计值）',
  })
  @IsInt({ message: 'rechargeAmountFen 必须是整数' })
  @Min(0, { message: 'rechargeAmountFen 不能为负数' })
  rechargeAmountFen: number;

  @ApiPropertyOptional({
    example: 1000,
    description: '当前名次对应纯利豆奖励（仅前 3 名返回）',
  })
  @IsOptional()
  @IsInt({ message: 'rewardBeans 必须是整数' })
  rewardBeans?: number;
}

export class InviteRushRankingResponseDto {
  @ApiProperty({
    description: '活动时间窗口（Asia/Shanghai）',
    type: InviteRushActivityPeriodDto,
  })
  @ValidateNested()
  @Type(() => InviteRushActivityPeriodDto)
  period: InviteRushActivityPeriodDto;

  @ApiProperty({
    description: '按充值金额降序排列的榜单（长度不超过 limit）',
    type: [InviteRushRankingEntryDto],
  })
  @IsArray({ message: 'entries 必须是数组' })
  @ValidateNested({ each: true })
  @Type(() => InviteRushRankingEntryDto)
  entries: InviteRushRankingEntryDto[];

  @ApiProperty({
    description: '当前登录门店的成绩与真实名次',
    type: InviteRushMyStatsDto,
  })
  @ValidateNested()
  @Type(() => InviteRushMyStatsDto)
  myStats: InviteRushMyStatsDto;
}
