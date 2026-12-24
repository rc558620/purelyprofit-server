// 结账销售单现场现金流水口径回归：券面/卡/余额抵扣不是门店现场现金，
// 现金流水按结账权威应收 + 开台/续费阶段已收的非券款项入账。
import { Money } from '../../../shared/money.utils';
import {
  createSettleSpaceSessionParams,
  createSpaceSessionRecord,
} from './space-session.spec-helpers';
import { buildSettlementSaleOrderParams } from './space-session-settlement-order.shared';
import type { CheckoutAssetsResolution } from './space-session-checkout-assets.shared';
import type { SettleSpaceSessionParams } from './space-session-settlement.types';
import type { SpaceSessionSettlement } from './space-sessions.types';

const buildCheckoutAssets = (params: {
  payableYuan: number;
  cardYuan?: number;
  voucherYuan?: number;
  balanceYuan?: number;
}): CheckoutAssetsResolution =>
  ({
    cardDeductionMoney: Money.fromInputYuan(params.cardYuan ?? 0),
    voucherDeductionMoney: Money.fromInputYuan(params.voucherYuan ?? 0),
    balanceDeductionMoney: Money.fromInputYuan(params.balanceYuan ?? 0),
    payableMoney: Money.fromInputYuan(params.payableYuan),
    card: null,
    voucherCode: null,
    balanceAssetId: null,
    customerId: null,
  }) as unknown as CheckoutAssetsResolution;

const buildParams = (overrides: {
  sessionOverrides?: Record<string, unknown>;
  settlementOverrides?: Partial<SpaceSessionSettlement>;
  renewRecords?: unknown[];
}): SettleSpaceSessionParams => {
  const base = createSettleSpaceSessionParams();
  return {
    ...base,
    session: {
      ...createSpaceSessionRecord(),
      ...overrides.sessionOverrides,
    } as unknown as SettleSpaceSessionParams['session'],
    settlement: {
      ...base.settlement,
      ...overrides.settlementOverrides,
    },
    ...(overrides.renewRecords
      ? {
          renewRecords:
            overrides.renewRecords as unknown as SettleSpaceSessionParams['renewRecords'],
        }
      : {}),
  };
};

describe('buildSettlementSaleOrderParams 现场现金流水', () => {
  it('旧团购券结账：消费 90、券抵 20，现金流水按实际应收 70 入账', () => {
    const params = buildParams({
      sessionOverrides: {
        prepaidCustomerPaymentMethod: 'groupon_voucher',
        prepaidAmount: 2000,
        prepaidVoucherFaceAmount: 2000,
        prepaidVoucherCode: 'VC-LEGACY-1',
      },
      settlementOverrides: {
        timeCost: 90,
        itemsCost: 0,
        voucherConsumption: 0,
        prepaidDeduction: 20,
        totalAmount: 70,
        totalRevenue: 70,
        grossRevenue: 70,
      },
    });

    const result = buildSettlementSaleOrderParams(
      params,
      params.settlement,
      buildCheckoutAssets({ payableYuan: 70 }),
    );

    expect(result.cashFlowAmountOverride).toBe(70);
  });

  it('现金预付款：开台已收现金仍计入现场流水', () => {
    const params = buildParams({
      sessionOverrides: {
        prepaidCustomerPaymentMethod: 'cash',
        prepaidAmount: 4400,
      },
      settlementOverrides: {
        timeCost: 44,
        itemsCost: 0,
        prepaidDeduction: 44,
        totalAmount: 0,
        totalRevenue: 0,
        grossRevenue: 0,
      },
    });

    const result = buildSettlementSaleOrderParams(
      params,
      params.settlement,
      buildCheckoutAssets({ payableYuan: 0 }),
    );

    expect(result.cashFlowAmountOverride).toBe(44);
  });

  it('历史脏数据：现金预付被误写进券面金额但无券标识时仍计入现场现金流', () => {
    const params = buildParams({
      sessionOverrides: {
        prepaidCustomerPaymentMethod: 'cash',
        prepaidPaymentMethod: 'cash',
        prepaidAmount: 4400,
        prepaidVoucherFaceAmount: 4400,
        prepaidVoucherCode: null,
        prepaidVoucherPlatform: null,
        prepaidGrouponCode: null,
        prepaidGrouponPlatform: null,
      },
      settlementOverrides: {
        timeCost: 44,
        itemsCost: 0,
        prepaidDeduction: 44,
        totalAmount: 0,
        totalRevenue: 0,
        grossRevenue: 0,
      },
    });

    const result = buildSettlementSaleOrderParams(
      params,
      params.settlement,
      buildCheckoutAssets({ payableYuan: 0 }),
    );

    expect(result.cashFlowAmountOverride).toBe(44);
  });

  it('历史脏数据：现金续费被误写券面金额但无券标识时仍计入现场现金流', () => {
    const params = buildParams({
      renewRecords: [
        {
          id: 'r1',
          amount: 44,
          addedMinutes: 60,
          paymentMethod: 'cash',
          voucherFaceAmount: 44,
          renewedAt: 1,
        },
      ],
      settlementOverrides: {
        timeCost: 44,
        itemsCost: 0,
        renewDeduction: 44,
        totalAmount: 0,
        totalRevenue: 0,
        grossRevenue: 0,
      },
    });

    const result = buildSettlementSaleOrderParams(
      params,
      params.settlement,
      buildCheckoutAssets({ payableYuan: 0 }),
    );

    expect(result.cashFlowAmountOverride).toBe(44);
  });

  it('会员卡抵扣：只计现场实收现金 60，不把卡抵扣 25 算作现金', () => {
    const params = buildParams({
      settlementOverrides: {
        timeCost: 0,
        itemsCost: 85,
        cardDeduction: 25,
        totalAmount: 85,
        totalRevenue: 85,
        grossRevenue: 85,
      },
    });

    const result = buildSettlementSaleOrderParams(
      params,
      params.settlement,
      buildCheckoutAssets({ payableYuan: 60, cardYuan: 25 }),
    );

    expect(result.cashFlowAmountOverride).toBe(60);
  });

  it('结账团购券/储值余额抵扣：按抵扣后现场应付入账', () => {
    const params = buildParams({
      settlementOverrides: {
        timeCost: 0,
        itemsCost: 50,
        totalAmount: 50,
        totalRevenue: 50,
        grossRevenue: 50,
      },
    });

    const result = buildSettlementSaleOrderParams(
      params,
      params.settlement,
      buildCheckoutAssets({
        payableYuan: 20,
        voucherYuan: 20,
        balanceYuan: 10,
      }),
    );

    expect(result.cashFlowAmountOverride).toBe(20);
  });
});
