import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

/** C 端「我的自助订单」跨会话默认分页大小 */
export const MY_SELF_ORDER_DEFAULT_LIMIT = 10;
/** C 端「我的自助订单」单页上限 */
export const MY_SELF_ORDER_MAX_LIMIT = 50;

/** C 端我的自助订单跨会话查询（仅需当前门店上下文，不要求 sessionId） */
export class ListMySelfOrdersQueryDto {
  @ApiPropertyOptional({
    example: 'v1:eyJrZXlzIjpbMTc2MTAwMDAwMDAwMF0sImlkIjozNX0',
    description: '分页游标（上一页返回的 nextCursor）；不传表示第一页',
  })
  @IsOptional()
  @IsString({ message: 'cursor 必须是字符串' })
  @MaxLength(256, { message: 'cursor 过长' })
  cursor?: string;

  @ApiPropertyOptional({
    example: MY_SELF_ORDER_DEFAULT_LIMIT,
    default: MY_SELF_ORDER_DEFAULT_LIMIT,
    description: `每页条数，默认 ${MY_SELF_ORDER_DEFAULT_LIMIT}，最大 ${MY_SELF_ORDER_MAX_LIMIT}`,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'limit 必须是整数' })
  @Min(1, { message: 'limit 最小为 1' })
  @Max(MY_SELF_ORDER_MAX_LIMIT, {
    message: `limit 最大为 ${MY_SELF_ORDER_MAX_LIMIT}`,
  })
  limit?: number;
}
