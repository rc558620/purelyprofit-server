import { Type } from 'class-transformer';
import { IsInt, IsOptional, Max, Min } from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';
import {
  INVITE_RUSH_DEFAULT_LIMIT,
  INVITE_RUSH_MAX_LIMIT,
} from '../invite-rush-activity.constants';

export class QueryInviteRushRankingDto {
  @ApiPropertyOptional({
    example: INVITE_RUSH_DEFAULT_LIMIT,
    description: `返回榜单条数上限（1~${INVITE_RUSH_MAX_LIMIT}），默认 ${INVITE_RUSH_DEFAULT_LIMIT}；无论 limit 多少，myStats 均返回当前门店真实名次与成绩`,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'limit 必须是整数' })
  @Min(1, { message: 'limit 最小为 1' })
  @Max(INVITE_RUSH_MAX_LIMIT, {
    message: `limit 最大为 ${INVITE_RUSH_MAX_LIMIT}`,
  })
  limit?: number;
}
