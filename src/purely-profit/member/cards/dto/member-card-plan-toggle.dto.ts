// 卡模板上下架入参：已售出的持卡实例不受模板上下架影响
import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsBoolean } from 'class-validator';
import { transformRawBoolean } from '../../../marketing/dto/marketing-product-transforms';

export class ToggleMemberCardPlanDto {
  @ApiProperty({ example: true, description: '是否上架' })
  @Transform(transformRawBoolean)
  @IsBoolean({ message: 'isActive 必须是布尔值' })
  isActive: boolean;
}
