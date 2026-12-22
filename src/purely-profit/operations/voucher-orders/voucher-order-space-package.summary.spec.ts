// 商家券单列表空间套餐摘要映射回归：类型派生、内容摘要、非空间套餐返回 null
import {
  buildListSpacePackageSummary,
  resolveListItemPackageKind,
} from './voucher-order-space-package.summary';

const baseRow = {
  id: 1,
  usage: 'space' as const,
  packageVersionId: null,
  packageVersion: null,
  packageName: null,
  spacePolicy: null,
  spaceIncludedMinutes: null,
  spaceHourlyRateFen: null,
  spaceReferencePriceFen: null,
};

describe('voucher-order-space-package.summary', () => {
  it('空间套餐行派生 space_fixed 并汇总冻结规则与内容摘要', () => {
    const row = {
      ...baseRow,
      id: 8,
      packageVersionId: 9,
      packageVersion: 2,
      packageName: '欢聚套餐',
      spacePolicy: 'waived',
      spaceReferencePriceFen: 0,
    };
    expect(resolveListItemPackageKind(row)).toBe('space_fixed');
    expect(
      buildListSpacePackageSummary(row, [
        {
          voucherOrderId: 8,
          kind: 'goods',
          productNameSnapshot: '百威啤酒',
          unitSnapshot: '瓶',
          quantityPerPack: 20,
          purchaseQuantity: 1,
          totalQuantity: 20,
          serviceMinutes: null,
        },
      ]),
    ).toEqual({
      version: 2,
      spacePolicy: 'waived',
      spacePolicyLabel: '本次免空间费',
      feeDescription: '本次开台至结账免空间费',
      includedMinutes: null,
      hourlyRateFen: null,
      referenceSpacePriceFen: 0,
      lines: [
        {
          kind: 'goods',
          productName: '百威啤酒',
          unit: '瓶',
          quantityPerPack: 20,
          purchaseQuantity: 1,
          totalQuantity: 20,
          serviceMinutes: null,
        },
      ],
    });
  });

  it('含时套餐展示超时费率与分钟', () => {
    const row = {
      ...baseRow,
      usage: 'space' as const,
      packageVersionId: 10,
      packageVersion: 3,
      spacePolicy: 'included_minutes',
      spaceIncludedMinutes: 180,
      spaceHourlyRateFen: 6000,
    };
    const summary = buildListSpacePackageSummary(row, []);
    expect(summary?.feeDescription).toBe(
      '本次开台含 180 分钟，超出部分按 ¥60.00/小时计费',
    );
    expect(summary?.includedMinutes).toBe(180);
    expect(summary?.hourlyRateFen).toBe(6000);
  });

  it('普通空间券/餐饮固定套餐/餐饮普通券不返回空间套餐摘要', () => {
    const historicalSpace = { ...baseRow, packageVersionId: null };
    expect(resolveListItemPackageKind(historicalSpace)).toBe('none');
    expect(buildListSpacePackageSummary(historicalSpace, [])).toBeNull();

    const catering = {
      ...baseRow,
      usage: 'scan_ordering' as const,
      packageName: '双人餐',
    };
    expect(resolveListItemPackageKind(catering)).toBe('catering_fixed');
    expect(buildListSpacePackageSummary(catering, [])).toBeNull();
  });
});
