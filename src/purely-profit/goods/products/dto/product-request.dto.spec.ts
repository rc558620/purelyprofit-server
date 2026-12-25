import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateProductDto, UpdateProductDto } from './product-request.dto';

const VALIDATE_OPTIONS = {
  whitelist: true,
  forbidNonWhitelisted: true,
  transformOptions: { enableImplicitConversion: true },
} as const;

const collectErrorProps = async (dto: object): Promise<string[]> => {
  const errors = await validate(dto, VALIDATE_OPTIONS);
  return errors.map((error) => error.property);
};

const CREATE_BASE = {
  name: '可乐',
  category: '饮品',
  price: 5,
  unit: '瓶',
};

describe('商品 DTO 空白字符校验', () => {
  it('合法商品创建参数可通过校验', async () => {
    const dto = plainToInstance(CreateProductDto, CREATE_BASE, {
      enableImplicitConversion: true,
    });

    await expect(collectErrorProps(dto)).resolves.toEqual([]);
  });

  it.each([
    ['name', { ...CREATE_BASE, name: '   ' }],
    ['category', { ...CREATE_BASE, category: '   ' }],
    ['unit', { ...CREATE_BASE, unit: '   ' }],
  ])('创建时纯空格 %s 会被拒绝', async (field, payload) => {
    const dto = plainToInstance(CreateProductDto, payload, {
      enableImplicitConversion: true,
    });

    await expect(collectErrorProps(dto)).resolves.toContain(field);
  });

  it.each([
    ['name', { name: '   ' }],
    ['category', { category: '   ' }],
    ['unit', { unit: '   ' }],
  ])('更新时纯空格 %s 会被拒绝', async (field, payload) => {
    const dto = plainToInstance(UpdateProductDto, payload, {
      enableImplicitConversion: true,
    });

    await expect(collectErrorProps(dto)).resolves.toContain(field);
  });

  it('更新时 costPrice 允许传 null 用于清空成本价', async () => {
    const dto = plainToInstance(
      UpdateProductDto,
      { costPrice: null },
      { enableImplicitConversion: true },
    );

    await expect(collectErrorProps(dto)).resolves.toEqual([]);
    expect(dto.costPrice).toBeNull();
  });
});
