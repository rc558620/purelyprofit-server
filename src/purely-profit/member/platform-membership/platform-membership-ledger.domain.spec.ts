import {
  buildBeanOverview,
  buildPointsOverview,
  calcMemberPlanPayment,
  calcPreviewResult,
} from './platform-membership-ledger.domain';
import type { StoreMembershipPointsLogRecord } from './platform-membership.types';

describe('buildBeanOverview pendingBeans', () => {
  it('无合伙人时返回全零，pendingBeans 为 0', () => {
    const result = buildBeanOverview(null);

    expect(result).toEqual({
      beanBalance: 0,
      totalEarnedBeans: 0,
      totalWithdrawnBeans: 0,
      pendingBeans: 0,
    });
  });

  it('正常场景：totalEarnedBeans > totalWithdrawnBeans + beanBalance，pendingBeans 为正数', () => {
    const result = buildBeanOverview({
      status: 'approved',
      beanBalance: 100,
      totalEarnedBeans: 500,
      totalWithdrawnBeans: 200,
    });

    expect(result).toEqual({
      beanBalance: 100,
      totalEarnedBeans: 500,
      totalWithdrawnBeans: 200,
      pendingBeans: 200, // 500 - 200 - 100 = 200
    });
  });

  it('钗制场景：totalEarnedBeans = totalWithdrawnBeans + beanBalance，pendingBeans 为 0', () => {
    const result = buildBeanOverview({
      status: 'approved',
      beanBalance: 300,
      totalEarnedBeans: 500,
      totalWithdrawnBeans: 200,
    });

    expect(result).toEqual({
      beanBalance: 300,
      totalEarnedBeans: 500,
      totalWithdrawnBeans: 200,
      pendingBeans: 0, // 500 - 200 - 300 = 0
    });
  });

  it('钗制场景：totalEarnedBeans < totalWithdrawnBeans + beanBalance，pendingBeans 钗制为 0', () => {
    const result = buildBeanOverview({
      status: 'approved',
      beanBalance: 400,
      totalEarnedBeans: 500,
      totalWithdrawnBeans: 200,
    });

    expect(result).toEqual({
      beanBalance: 400,
      totalEarnedBeans: 500,
      totalWithdrawnBeans: 200,
      pendingBeans: 0, // 500 - 200 - 400 = -100 → clamped to 0
    });
  });

  it('传入 withdrawals 域的待结算豆时优先使用权威口径，不再按恒等式推导', () => {
    const result = buildBeanOverview(
      {
        status: 'approved',
        beanBalance: 300,
        totalEarnedBeans: 500,
        totalWithdrawnBeans: 200,
      },
      200,
    );

    expect(result.pendingBeans).toBe(200);
    expect(result.beanBalance).toBe(300);
    expect(result.totalEarnedBeans).toBe(500);
    expect(result.totalWithdrawnBeans).toBe(200);
  });
});

describe('buildPointsOverview deductibleAmount & canUsePoints', () => {
  const makeLogs = (
    overrides: Partial<StoreMembershipPointsLogRecord>[] = [],
  ) =>
    overrides.map(
      (o, i) =>
        ({
          id: i + 1,
          source: 'purchase_bonus',
          changeType: 'increase' as const,
          changeAmount: 100,
          description: '测试积分',
          expireAt: null,
          createdAt: new Date(),
          ...o,
        }) satisfies StoreMembershipPointsLogRecord,
    );

  it('0 积分：deductibleAmount=0, canUsePoints=false', () => {
    const result = buildPointsOverview(0, makeLogs());
    expect(result.deductibleAmount).toBe(0);
    expect(result.canUsePoints).toBe(false);
  });

  it('99 积分（不足 100）：deductibleAmount=0, canUsePoints=false', () => {
    const result = buildPointsOverview(99, makeLogs());
    expect(result.deductibleAmount).toBe(0);
    expect(result.canUsePoints).toBe(false);
  });

  it('100 积分（恰好 1 元）：deductibleAmount=100, canUsePoints=true', () => {
    const result = buildPointsOverview(100, makeLogs());
    expect(result.deductibleAmount).toBe(100);
    expect(result.canUsePoints).toBe(true);
  });

  it('150 积分：向下取整为 1 元，deductibleAmount=100', () => {
    const result = buildPointsOverview(150, makeLogs());
    expect(result.deductibleAmount).toBe(100);
    expect(result.canUsePoints).toBe(true);
  });

  it('1234 积分：向下取整为 12 元，deductibleAmount=1200', () => {
    const result = buildPointsOverview(1234, makeLogs());
    expect(result.deductibleAmount).toBe(1200);
    expect(result.canUsePoints).toBe(true);
  });

  it('totalEarned / totalSpent 仍按 logs 聚合，不受 deductibleAmount 影响', () => {
    const result = buildPointsOverview(
      500,
      makeLogs([
        { changeType: 'increase', changeAmount: 300 },
        { changeType: 'increase', changeAmount: 200 },
        { changeType: 'decrease', changeAmount: 50 },
      ]),
    );
    expect(result.totalEarned).toBe(500);
    expect(result.totalSpent).toBe(50);
    expect(result.availablePoints).toBe(500);
    expect(result.deductibleAmount).toBe(500); // 500/100*100 = 500
  });

  it('自定义 pointsRate=200 时正确计算', () => {
    const result = buildPointsOverview(300, makeLogs(), 200);
    expect(result.deductibleAmount).toBe(100); // 300/200=1.5 floor=1 *100=100
    expect(result.canUsePoints).toBe(true); // 300 >= 200
  });
});

describe('buildBeanOverview 直接取传入的合伙人', () => {
  it('传入 approved 合伙人时正确返回', () => {
    const result = buildBeanOverview({
      status: 'approved',
      beanBalance: 200,
      totalEarnedBeans: 500,
      totalWithdrawnBeans: 100,
    });

    expect(result).toEqual({
      beanBalance: 200,
      totalEarnedBeans: 500,
      totalWithdrawnBeans: 100,
      pendingBeans: 200, // 500 - 100 - 200 = 200
    });
  });
});

describe('calcMemberPlanPayment 抵扣公式', () => {
  it('纯利豆抵扣金额按整数豆向下取整，不与实际扣豆数脱节', () => {
    const result = calcMemberPlanPayment({
      planPrice: 36900,
      requestedPoints: 0,
      availablePoints: 0,
      requestedBeans: 1000,
      availableBeans: 1000,
    });

    // 369 元的 50% 上限为 184.50 元，但只能扣整豆：184 豆 = 184 元
    expect(result.actualBeansUsed).toBe(184);
    expect(result.beanDeductAmount).toBe(18400);
    expect(result.finalAmount).toBe(18500);
  });

  it('小额套餐不能出现抵扣了金额却 0 豆的免费折扣', () => {
    const result = calcMemberPlanPayment({
      planPrice: 3,
      requestedPoints: 0,
      availablePoints: 0,
      requestedBeans: 100,
      availableBeans: 100,
    });

    expect(result.actualBeansUsed).toBe(0);
    expect(result.beanDeductAmount).toBe(0);
    expect(result.finalAmount).toBe(3);
  });

  it('预览积分上限按豆后价格计算，与实际扣减上限一致', () => {
    const result = calcPreviewResult({
      planPrice: 36900,
      requestedPoints: 20000,
      availablePoints: 20000,
      requestedBeans: 1000,
      availableBeans: 1000,
    });

    expect(result.beanDeductAmount).toBe(18400);
    expect(result.priceAfterBeans).toBe(18500);
    // 185 元的 30% = 55.50 元，而不是原价 30% 的 110.70 元
    expect(result.maxPointsDeductAmount).toBe(5550);
    expect(result.pointsDeductAmount).toBe(5550);
  });

  it('预览最大豆抵扣额同样按整数豆口径展示', () => {
    const result = calcPreviewResult({
      planPrice: 36900,
      requestedPoints: 0,
      availablePoints: 0,
      requestedBeans: 1000,
      availableBeans: 1000,
    });

    expect(result.maxBeanDeductAmount).toBe(18400);
  });
});
