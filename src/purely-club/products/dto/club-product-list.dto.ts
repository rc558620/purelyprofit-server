// C 端商品列表查询参数 DTO
import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import {
  transformOptionalBoolean,
  transformOptionalInt,
} from '../../../purely-profit/stores/dto/store-response.dto';

export class ListClubProductsQueryDto {
  @ApiPropertyOptional({
    example: true,
    description: '是否仅返回精选/热门商品；首页可传 true',
  })
  @IsOptional()
  @Transform(transformOptionalBoolean)
  @IsBoolean({ message: 'featured 必须是布尔值' })
  featured?: boolean;

  @ApiPropertyOptional({
    example: 3,
    description: '按分类 ID 筛选；不传则返回全部分类',
  })
  @IsOptional()
  @Transform(transformOptionalInt)
  @IsInt({ message: 'categoryId 必须是整数' })
  @Min(1, { message: 'categoryId 必须大于等于 1' })
  categoryId?: number;

  @ApiPropertyOptional({
    example: 6,
    description: '返回条数上限；不传则按接口默认行为返回',
  })
  @IsOptional()
  @Transform(transformOptionalInt)
  @IsInt({ message: 'limit 必须是整数' })
  @Min(1, { message: 'limit 必须大于等于 1' })
  @Max(50, { message: 'limit 必须小于等于 50' })
  limit?: number;

  @ApiPropertyOptional({
    example: 27,
    description:
      '游标分页：取上一页最后一条商品的 id，按 id 倒序翻页；与 limit 搭配使用',
  })
  @IsOptional()
  @Transform(transformOptionalInt)
  @IsInt({ message: 'cursor 必须是整数' })
  @Min(1, { message: 'cursor 必须大于 0' })
  cursor?: number;

  @ApiPropertyOptional({
    example: '泡澡',
    description:
      '商品名称模糊搜索关键字；不传或空串返回全部，最长 30 个字符，不支持通配符',
  })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString({ message: 'keyword 必须是字符串' })
  @MaxLength(30, { message: '搜索关键字长度不能超过 30 个字符' })
  @Matches(/^[^%_\\]*$/, {
    message: '搜索关键字不能包含通配符 %、_ 或反斜杠',
  })
  keyword?: string;
}
