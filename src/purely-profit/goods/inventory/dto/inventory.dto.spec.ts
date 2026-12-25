// 库存调整 DTO 校验测试：显式 null 必须被拒绝，不能被 @ValidateIf 短路
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { AdjustInventoryDto } from './inventory.dto';

const basePayload = {
  productId: 101,
  adjustType: 'manual',
};

describe('AdjustInventoryDto', () => {
  it('delta 显式传 null 时被拒绝，不会流进业务层', async () => {
    const dto = plainToInstance(AdjustInventoryDto, {
      ...basePayload,
      mode: 'delta',
      delta: null,
    });

    const errors = await validate(dto);

    expect(errors.map((error) => error.property)).toContain('delta');
  });

  it('targetStock 显式传 null 时被拒绝', async () => {
    const dto = plainToInstance(AdjustInventoryDto, {
      ...basePayload,
      mode: 'set',
      targetStock: null,
    });

    const errors = await validate(dto);

    expect(errors.map((error) => error.property)).toContain('targetStock');
  });

  it('合法入参不产生校验错误', async () => {
    const dto = plainToInstance(AdjustInventoryDto, {
      ...basePayload,
      mode: 'delta',
      delta: 5,
    });

    const errors = await validate(dto);

    expect(errors).toHaveLength(0);
  });
});
