// 团购券报价凭证回归：普通空间券计费配置必须绑定到报价版本，改配后旧报价失效
import {
  assertVoucherOrderQuoteVersion,
  buildVoucherOrderQuoteVersion,
  type VoucherOrderQuoteVersionInput,
} from './club-voucher-order-quote.helper';
import type { ClubVoucherPricing } from './club-voucher-order-context.service';

const buildPricing = (): ClubVoucherPricing => ({
  originalAmountFen: 8800,
  discountAmountFen: 0,
  paidAmountFen: 8800,
  pointsDeductFen: 0,
  pointsUsed: 0,
  memberAmountFen: 8800,
  afterDiscountAmountFen: 8800,
  reduceFen: 0,
  reduceRules: [],
  promotionDiscountFen: 0,
  promotionType: null,
  promotionTag: null,
  discountRate: null,
  memberDiscountRate: null,
  memberWins: false,
});

const buildInput = (
  overrides: Partial<VoucherOrderQuoteVersionInput> = {},
): VoucherOrderQuoteVersionInput => ({
  storeId: 11,
  productId: 21,
  productPrice: 8800,
  packageVersionId: null,
  packageVersion: 0,
  quantity: 1,
  personCount: 2,
  usePoints: false,
  pricing: buildPricing(),
  billingMode: 'timed',
  hourlyRate: 6000,
  countdownMinutes: null,
  countdownPrice: null,
  autoCheckout: false,
  ...overrides,
});

describe('buildVoucherOrderQuoteVersion 计费配置绑定', () => {
  it('相同输入生成相同版本；未传计费字段与传 null 等价', () => {
    expect(buildVoucherOrderQuoteVersion(buildInput())).toBe(
      buildVoucherOrderQuoteVersion(buildInput()),
    );

    const omitted = buildInput({
      billingMode: undefined,
      hourlyRate: undefined,
      countdownMinutes: undefined,
      countdownPrice: undefined,
      autoCheckout: undefined,
    });
    const nulled = buildInput({
      billingMode: null,
      hourlyRate: null,
      countdownMinutes: null,
      countdownPrice: null,
      autoCheckout: null,
    });
    expect(buildVoucherOrderQuoteVersion(omitted)).toBe(
      buildVoucherOrderQuoteVersion(nulled),
    );
  });

  it('修改计费模式/小时费率/倒计时配置后旧报价凭证失效', () => {
    const original = buildVoucherOrderQuoteVersion(buildInput());

    const changedMode = buildVoucherOrderQuoteVersion(
      buildInput({
        billingMode: 'countdown',
        hourlyRate: null,
        countdownMinutes: 60,
        countdownPrice: 6000,
      }),
    );
    const changedRate = buildVoucherOrderQuoteVersion(
      buildInput({ hourlyRate: 6800 }),
    );
    const changedCountdown = buildVoucherOrderQuoteVersion(
      buildInput({
        billingMode: 'countdown',
        hourlyRate: null,
        countdownMinutes: 90,
        countdownPrice: 6000,
      }),
    );
    const changedAutoCheckout = buildVoucherOrderQuoteVersion(
      buildInput({ autoCheckout: true }),
    );

    for (const changed of [
      changedMode,
      changedRate,
      changedCountdown,
      changedAutoCheckout,
    ]) {
      expect(changed).not.toBe(original);
      expect(() => assertVoucherOrderQuoteVersion(original, changed)).toThrow(
        /商品价格或套餐已变化/,
      );
    }
  });

  it('普通券未回传报价凭证时兼容旧客户端放行；传入不一致仍拒绝', () => {
    const current = buildVoucherOrderQuoteVersion(buildInput());

    expect(() =>
      assertVoucherOrderQuoteVersion(undefined, current, { required: false }),
    ).not.toThrow();
    expect(() =>
      assertVoucherOrderQuoteVersion('', current, { required: false }),
    ).not.toThrow();
    expect(() =>
      assertVoucherOrderQuoteVersion('v1:stale', current, { required: false }),
    ).toThrow(/商品价格或套餐已变化/);
    // 默认（套餐券）保持强制校验
    expect(() => assertVoucherOrderQuoteVersion(undefined, current)).toThrow(
      /商品价格或套餐已变化/,
    );
  });
});
