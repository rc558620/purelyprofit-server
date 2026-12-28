// 卡模板计数字段拒绝 parseInt 静默截断回归测试（#6 后端入口）
import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  CreateMemberCardPlanDto,
  UpdateMemberCardPlanDto,
} from './member-card-plan.dto';

const BASE_CREATE = {
  name: '十次卡',
  kind: 'times',
  price: 100,
  validDays: 30,
  totalTimes: 10,
};

describe('MemberCardPlanDto 整数严格转换', () => {
  it.each(['1.5', '2次', '1e2'])(
    '创建时 perUseTimes=%s 不能被 parseInt 截断通过',
    async (value) => {
      const dto = plainToInstance(CreateMemberCardPlanDto, {
        ...BASE_CREATE,
        perUseTimes: value,
      });
      const errors = await validate(dto);
      expect(errors.some((item) => item.property === 'perUseTimes')).toBe(true);
    },
  );

  it('干净的整数字符串与 number 仍正常转换通过', async () => {
    const fromString = plainToInstance(CreateMemberCardPlanDto, {
      ...BASE_CREATE,
      perUseTimes: '2',
    });
    expect(await validate(fromString)).toEqual([]);
    expect(fromString.perUseTimes).toBe(2);
  });

  it.each([
    { field: 'maxGuestPerUse', value: '2次' },
    { field: 'purchaseLimit', value: '1.5' },
    { field: 'perUseTimes', value: '0.5' },
  ])('创建时 $field=$value 被 @IsInt 拒绝', async ({ field, value }) => {
    const dto = plainToInstance(CreateMemberCardPlanDto, {
      ...BASE_CREATE,
      [field]: value,
    });
    const errors = await validate(dto);
    expect(errors.some((item) => item.property === field)).toBe(true);
  });

  it('编辑时 perUseTimes="2次" 同样被拒绝，不误改为 2 次', async () => {
    const dto = plainToInstance(UpdateMemberCardPlanDto, {
      perUseTimes: '2次',
    });
    const errors = await validate(dto);
    expect(errors.some((item) => item.property === 'perUseTimes')).toBe(true);
  });
});
