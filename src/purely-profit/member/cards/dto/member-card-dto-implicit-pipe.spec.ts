// 真实全局 ValidationPipe 参数（enableImplicitConversion: true）下的卡 DTO 校验回归测试
import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import {
  CreateMemberCardPlanDto,
  UpdateMemberCardPlanDto,
} from './member-card-plan.dto';
import { AdjustMemberCardTimesDto } from './adjust-member-card-times.dto';
import { ToggleMemberCardPlanDto } from './member-card-plan-toggle.dto';

const PIPE_OPTIONS = { enableImplicitConversion: true };

const validateWithPipe = (
  cls: new () => object,
  body: Record<string, unknown>,
) => validateSync(plainToInstance(cls, body, PIPE_OPTIONS));

const baseCreate = {
  name: '十次卡',
  kind: 'times',
  price: 100,
  validDays: 30,
  totalTimes: 10,
};

describe('会员卡卡模板/调次 DTO 在真实隐式转换管道下的严格性', () => {
  it.each(['1e2', '0x10', '1.5', 'abc'])(
    'perUseTimes 非纯整数字符串 %s 被 400 拒绝，不被隐式 Number 转换放行',
    (input) => {
      expect(
        validateWithPipe(CreateMemberCardPlanDto, {
          ...baseCreate,
          perUseTimes: input,
        }).length,
      ).toBeGreaterThan(0);
      expect(
        validateWithPipe(UpdateMemberCardPlanDto, { perUseTimes: input })
          .length,
      ).toBeGreaterThan(0);
    },
  );

  it('perUseTimes 空串按空值处理（undefined 走默认 1），纯整数串正常转换', () => {
    const empty = plainToInstance(
      CreateMemberCardPlanDto,
      { ...baseCreate, perUseTimes: '' },
      PIPE_OPTIONS,
    );
    expect(empty.perUseTimes).toBeUndefined();
    expect(validateSync(empty)).toHaveLength(0);

    const normal = plainToInstance(
      CreateMemberCardPlanDto,
      { ...baseCreate, perUseTimes: '2' },
      PIPE_OPTIONS,
    );
    expect(normal.perUseTimes).toBe(2);
    expect(validateSync(normal)).toHaveLength(0);
  });

  it('调次 delta 拒绝 1e2 / 0x10 与 0，接受正常正负整数', () => {
    for (const delta of ['1e2', '0x10', 0, '0']) {
      expect(
        validateWithPipe(AdjustMemberCardTimesDto, { delta, remark: '补次' })
          .length,
      ).toBeGreaterThan(0);
    }
    for (const delta of [-3, '2']) {
      expect(
        validateWithPipe(AdjustMemberCardTimesDto, { delta, remark: '补次' }),
      ).toHaveLength(0);
    }
  });

  it('售价拒绝小于 0.01 或超过两位小数的输入，防止四舍五入成 0 分免费卡', () => {
    for (const price of [0.001, 19.999, 0, -1]) {
      expect(
        validateWithPipe(CreateMemberCardPlanDto, { ...baseCreate, price })
          .length,
      ).toBeGreaterThan(0);
    }
    expect(
      validateWithPipe(CreateMemberCardPlanDto, {
        ...baseCreate,
        price: 19.99,
      }),
    ).toHaveLength(0);
  });

  it('isActive 拒绝字符串 "false"/"true"（隐式 Boolean 翻转拦截），接受布尔值', () => {
    expect(
      validateWithPipe(ToggleMemberCardPlanDto, { isActive: 'false' }).length,
    ).toBeGreaterThan(0);
    expect(
      validateWithPipe(CreateMemberCardPlanDto, {
        ...baseCreate,
        isActive: 'false',
      }).length,
    ).toBeGreaterThan(0);
    expect(
      validateWithPipe(UpdateMemberCardPlanDto, { isActive: 'true' }).length,
    ).toBeGreaterThan(0);
    expect(
      validateWithPipe(UpdateMemberCardPlanDto, { isActive: false }),
    ).toHaveLength(0);
  });

  it('Update 不可空字段显式传 null 返回校验错误（400 而非落库 500），可空字段仍允许 null 清空', () => {
    for (const body of [
      { price: null },
      { kind: null },
      { validDays: null },
      { isActive: null },
      { usableSpaceTypes: null },
      { usableWeekdays: null },
    ]) {
      expect(
        validateWithPipe(UpdateMemberCardPlanDto, body).length,
      ).toBeGreaterThan(0);
    }
    // 可空清空字段不受影响
    expect(
      validateWithPipe(UpdateMemberCardPlanDto, {
        originalPrice: null,
        maxGuestPerUse: null,
        purchaseLimit: null,
      }),
    ).toHaveLength(0);
  });
});
