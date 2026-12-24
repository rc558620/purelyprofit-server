import {
  computeCustomerConsumptionStats,
  computeCustomerRefundStats,
  filterRefundedOrdersWithConsumption,
} from './marketing-customer-consumption-stats.util';
import type { PrismaService } from '../../prisma/prisma.service';

describe('marketing-customer-consumption-stats', () => {
  it('退款冲减覆盖全渠道已记消费的退款单，兼容历史微信券不误冲减', async () => {
    const refundedOrders = [
      {
        orderNo: 'VC-BALANCE-1',
        paymentChannel: 'balance',
        refundAmountFen: 5000,
        pointsDeductFen: 500,
      },
      {
        orderNo: 'VC-WECHAT-NEW',
        paymentChannel: 'wechat',
        refundAmountFen: 3000,
        pointsDeductFen: 0,
      },
      {
        orderNo: 'VC-WECHAT-ZERO',
        paymentChannel: 'wechat',
        refundAmountFen: 0,
        pointsDeductFen: 2000,
      },
      {
        orderNo: 'VC-WECHAT-LEGACY',
        paymentChannel: 'wechat',
        refundAmountFen: 8000,
        pointsDeductFen: 0,
      },
      {
        orderNo: 'VC-WECHAT-FREE',
        paymentChannel: 'wechat',
        refundAmountFen: 0,
        pointsDeductFen: 0,
      },
    ];
    const prisma = {
      clubVoucherOrder: {
        findMany: jest.fn().mockResolvedValue(refundedOrders),
      },
      marketingConsumption: {
        findMany: jest
          .fn()
          .mockResolvedValue([
            { orderNo: 'VC-WECHAT-NEW' },
            { orderNo: 'VC-WECHAT-ZERO' },
          ]),
      },
    } as unknown as PrismaService;

    const result = await computeCustomerRefundStats(prisma, 324);

    expect(result).toEqual({
      refundedCents: 5000 + 500 + 3000 + 2000,
      refundCount: 3,
    });
  });

  it('filterRefundedOrdersWithConsumption：无退款金额或全零单不参与冲减', async () => {
    const prisma = {
      marketingConsumption: { findMany: jest.fn().mockResolvedValue([]) },
    } as unknown as PrismaService;

    const result = await filterRefundedOrdersWithConsumption(prisma, [
      {
        orderNo: 'A',
        paymentChannel: 'balance',
        refundAmountFen: null,
        pointsDeductFen: 100,
      },
      {
        orderNo: 'B',
        paymentChannel: 'balance',
        refundAmountFen: 0,
        pointsDeductFen: 0,
      },
      {
        orderNo: 'C',
        paymentChannel: 'balance',
        refundAmountFen: 100,
        pointsDeductFen: 0,
      },
    ]);

    expect(result.map((order) => order.orderNo)).toEqual(['C']);
  });

  it('computeCustomerConsumptionStats：累计消费/次数按全渠道退款单冲减', async () => {
    const prisma = {
      marketingConsumption: {
        aggregate: jest
          .fn()
          .mockResolvedValueOnce({ _sum: { amount: 20000 } })
          .mockResolvedValueOnce({
            _count: { _all: 5 },
            _max: { createdAt: new Date('2026-12-01T00:00:00.000Z') },
          }),
        findMany: jest.fn().mockResolvedValue([{ orderNo: 'VC-WECHAT-1' }]),
      },
      clubVoucherOrder: {
        findMany: jest.fn().mockResolvedValue([
          {
            orderNo: 'VC-WECHAT-1',
            paymentChannel: 'wechat',
            refundAmountFen: 4000,
            pointsDeductFen: 500,
          },
        ]),
      },
    } as unknown as PrismaService;

    const result = await computeCustomerConsumptionStats(prisma, 9);

    expect(result.totalSpentCents).toBe(20000 - 4500);
    expect(result.visitCount).toBe(5 - 1);
    expect(result.lastVisitAt).toEqual(new Date('2026-12-01T00:00:00.000Z'));
  });
});
