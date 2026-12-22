// 空间套餐可选项查询 DTO 单测：严格校验下 storeId/分页/搜索字段必须全部在 DTO 白名单内
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { SpacePackageOptionsQueryDto } from './marketing-product-space-package.dto';

/** 复刻全局 ValidationPipe 的严格分支配置 */
const VALIDATE_OPTIONS = {
  whitelist: true,
  forbidNonWhitelisted: true,
  transformOptions: { enableImplicitConversion: true },
} as const;

const buildDto = (
  payload: Record<string, unknown>,
): SpacePackageOptionsQueryDto =>
  plainToInstance(SpacePackageOptionsQueryDto, payload, {
    enableImplicitConversion: true,
  });

const collectErrorProps = async (dto: object): Promise<string[]> => {
  const errors = await validate(dto, VALIDATE_OPTIONS);
  return errors.map((error) => error.property);
};

describe('SpacePackageOptionsQueryDto', () => {
  it('包含 storeId/limit/cursor/keyword/categoryName 的查询不报多余属性', async () => {
    const dto = buildDto({
      storeId: '42',
      limit: '200',
      cursor: '120',
      keyword: '啤酒',
      categoryName: '酒水',
    });

    await expect(collectErrorProps(dto)).resolves.toEqual([]);
    expect(dto.storeId).toBe(42);
    expect(dto.limit).toBe(200);
    expect(dto.cursor).toBe(120);
    expect(dto.keyword).toBe('啤酒');
    expect(dto.categoryName).toBe('酒水');
  });

  it('空 storeId 视为未传；非法 storeId 被拒绝', async () => {
    const empty = buildDto({ storeId: '' });
    await expect(collectErrorProps(empty)).resolves.toEqual([]);
    expect(empty.storeId).toBeNull();

    const invalid = buildDto({ storeId: 'abc' });
    await expect(collectErrorProps(invalid)).resolves.toContain('storeId');
  });

  it('未声明的查询字段仍按严格模式拒绝', async () => {
    const dto = buildDto({ storeId: '42', unknownField: 'x' });
    await expect(collectErrorProps(dto)).resolves.toContain('unknownField');
  });
});
