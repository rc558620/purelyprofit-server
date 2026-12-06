import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsInt, IsOptional, IsString, Max, Min } from 'class-validator';
import { transformOptionalInt } from '../../../purely-profit/stores/dto/store-response.dto';

/** 开发者跨商家流水默认页大小 / 上限 */
export const PULSE_DEV_LEDGER_DEFAULT_LIMIT = 50;
export const PULSE_DEV_LEDGER_MAX_LIMIT = 100;

/**
 * 兼容流水接口（/pulse/membership/points/logs、/beans/logs）的游标分页参数。
 *
 * 不传 cursor / limit 时保持旧行为（由服务层按聚合口径返回）；
 * 传入后按 `(createdAt, id)` 倒序游标分页，避免开发者跨商家视图全表下发。
 */
export class GetPulseMembershipLedgerQueryDto {
  @ApiPropertyOptional({
    example: '1749724800000_1024',
    description: '上一页返回的 nextCursor，首次请求不传',
  })
  @IsOptional()
  @IsString({ message: '游标必须是字符串' })
  cursor?: string;

  @ApiPropertyOptional({
    example: PULSE_DEV_LEDGER_DEFAULT_LIMIT,
    description: `每页条数，默认 ${PULSE_DEV_LEDGER_DEFAULT_LIMIT}，最大 ${PULSE_DEV_LEDGER_MAX_LIMIT}`,
  })
  @IsOptional()
  @Transform(transformOptionalInt)
  @IsInt({ message: '每页条数必须是整数' })
  @Min(1, { message: '每页条数必须大于等于 1' })
  @Max(PULSE_DEV_LEDGER_MAX_LIMIT, {
    message: `每页条数不能超过 ${PULSE_DEV_LEDGER_MAX_LIMIT}`,
  })
  limit?: number;
}
