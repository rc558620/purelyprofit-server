// 客存列表 query DTO 校验单测：expiring 布尔转换不能把字符串 'false' 变成 true
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  ListCustodyOrdersQueryDto,
  UpdateCustodySettingsDto,
} from './custody-request.dto';

describe('ListCustodyOrdersQueryDto.expiring 转换', () => {
  it('字符串 "false" 转为 false 而非 truthy 字符串的 true', async () => {
    const dto = plainToInstance(ListCustodyOrdersQueryDto, {
      expiring: 'false',
    });
    expect(dto.expiring).toBe(false);
    await expect(validate(dto)).resolves.toEqual([]);
  });

  it('字符串 "true" 转为 true', async () => {
    const dto = plainToInstance(ListCustodyOrdersQueryDto, {
      expiring: 'true',
    });
    expect(dto.expiring).toBe(true);
    await expect(validate(dto)).resolves.toEqual([]);
  });

  it('非布尔语义字符串（如 "yes"）仍被 IsBoolean 拦截报 400', async () => {
    const dto = plainToInstance(ListCustodyOrdersQueryDto, { expiring: 'yes' });
    const errors = await validate(dto);
    expect(errors.length).toBeGreaterThan(0);
  });
});

describe('UpdateCustodySettingsDto.unitOptions 元素长度校验', () => {
  const validateUnits = async (unitOptions: unknown) => {
    const dto = plainToInstance(UpdateCustodySettingsDto, { unitOptions });
    return validate(dto);
  };

  it('合法的 1~10 字单位列表通过校验', async () => {
    await expect(validateUnits(['瓶', '杯', '1234567890'])).resolves.toEqual(
      [],
    );
  });

  it('空串与纯超长单项（>10 字）被拦截', async () => {
    const emptyErrors = await validateUnits(['瓶', '']);
    expect(emptyErrors.some((e) => e.property === 'unitOptions')).toBe(true);

    const longErrors = await validateUnits(['12345678901']);
    expect(longErrors.some((e) => e.property === 'unitOptions')).toBe(true);
  });

  it('数组超过 20 项或非字符串元素被拦截', async () => {
    const tooMany = Array.from({ length: 21 }, (_, i) => `u${i}`);
    const tooManyErrors = await validateUnits(tooMany);
    expect(tooManyErrors.some((e) => e.property === 'unitOptions')).toBe(true);

    const nonStringErrors = await validateUnits(['瓶', 123]);
    expect(nonStringErrors.some((e) => e.property === 'unitOptions')).toBe(
      true,
    );
  });
});
