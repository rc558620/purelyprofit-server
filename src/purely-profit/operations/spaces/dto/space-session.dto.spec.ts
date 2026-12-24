import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  CheckoutSpaceSessionPreviewDto,
  CheckoutSpaceSessionDto,
} from './space-session.dto';
import { OpenSpaceSessionDto } from './space-session-open.request.dto';

describe('Space Session DTO', () => {
  it('CheckoutSpaceSessionPreviewDto 兼容 timeFeeMode 与 countdownFeeMode', async () => {
    const dto = plainToInstance(CheckoutSpaceSessionPreviewDto, {
      countdownFeeMode: 'timed',
      timeFeeMode: 'timed',
    });

    const errors = await validate(dto, {
      whitelist: true,
      forbidNonWhitelisted: true,
    });

    expect(errors).toHaveLength(0);
  });

  it('CheckoutSpaceSessionDto 兼容 timeFeeMode 与 countdownFeeMode', async () => {
    const dto = plainToInstance(CheckoutSpaceSessionDto, {
      paymentMethod: 'cash',
      countdownFeeMode: 'fixed',
      timeFeeMode: 'unit_price',
      lockId: 'space_lock_xxx',
      lockedAt: 1715695200000,
    });

    const errors = await validate(dto, {
      whitelist: true,
      forbidNonWhitelisted: true,
    });

    expect(errors).toHaveLength(0);
  });

  it('CheckoutSpaceSessionDto 接受多资产抵扣明细与预期应付', async () => {
    const dto = plainToInstance(CheckoutSpaceSessionDto, {
      paymentMethod: 'cash',
      lockId: 'space_lock_xxx',
      lockedAt: 1715695200000,
      expectedPayable: 20,
      settlements: [
        { kind: 'member_card', target: 'time_fee', assetId: '8', amount: 100 },
        { kind: 'voucher', target: 'items', assetId: 'VC-1', amount: 50 },
        { kind: 'balance', target: 'total', amount: 20 },
      ],
    });

    const errors = await validate(dto, {
      whitelist: true,
      forbidNonWhitelisted: true,
    });

    expect(errors).toHaveLength(0);
  });

  it('CheckoutSpaceSessionDto 接受负数预期应付（应退场景）', async () => {
    const dto = plainToInstance(CheckoutSpaceSessionDto, {
      paymentMethod: 'cash',
      lockId: 'space_lock_xxx',
      lockedAt: 1715695200000,
      expectedPayable: -11,
    });

    const errors = await validate(dto, {
      whitelist: true,
      forbidNonWhitelisted: true,
    });

    expect(errors).toHaveLength(0);
  });

  it('CheckoutSpaceSessionDto 拒绝非法的抵扣资产类型', async () => {
    const dto = plainToInstance(CheckoutSpaceSessionDto, {
      paymentMethod: 'cash',
      lockId: 'space_lock_xxx',
      lockedAt: 1715695200000,
      expectedPayable: -1,
      settlements: [{ kind: 'unknown_asset', target: 'total', amount: 1 }],
    });

    const errors = await validate(dto, {
      whitelist: true,
      forbidNonWhitelisted: true,
    });

    const errorProperties = errors.map((error) => error.property);
    expect(errorProperties).toEqual(expect.arrayContaining(['settlements']));
    expect(errorProperties).not.toContain('expectedPayable');
  });
});

describe('OpenSpaceSessionDto billingConfigConfirmed', () => {
  const transformAndValidate = async (payload: Record<string, unknown>) => {
    const dto = plainToInstance(
      OpenSpaceSessionDto,
      { billingMode: 'timed', ...payload },
      { enableImplicitConversion: true },
    );
    const errors = await validate(dto);
    return { errors, dto };
  };

  it('接受布尔 false / true 与缺省', async () => {
    for (const billingConfigConfirmed of [false, true, undefined]) {
      const { errors, dto } = await transformAndValidate(
        billingConfigConfirmed === undefined ? {} : { billingConfigConfirmed },
      );
      expect(errors).toHaveLength(0);
      expect(dto.billingConfigConfirmed).toBe(billingConfigConfirmed);
    }
  });

  it('拒绝字符串 "false"（不得被 enableImplicitConversion 转成 true）', async () => {
    const { errors, dto } = await transformAndValidate({
      billingConfigConfirmed: 'false',
    });

    expect(errors).toHaveLength(1);
    expect(errors[0].property).toBe('billingConfigConfirmed');
    expect(dto.billingConfigConfirmed).toBe('false');
  });

  it('拒绝字符串 "true" 与 null（只接受 JSON 布尔）', async () => {
    for (const billingConfigConfirmed of ['true', null]) {
      const { errors } = await transformAndValidate({ billingConfigConfirmed });
      expect(errors).toHaveLength(1);
      expect(errors[0].property).toBe('billingConfigConfirmed');
    }
  });
});
