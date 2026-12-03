// 退款发起即广播的回归用例：
// 占位写入后必须立刻推 refunding，否则商家端会停在「未确认」且按钮可点，
// 直到退款落终态才刷成「已退款」——这段窗口是真实可操作风险。
jest.mock('./club-voucher-order-refund-settlement.helper', () => ({
  claimRefundSlot: jest.fn(),
  releaseRefundSlot: jest.fn(),
  settleRefundTerminal: jest.fn(),
}));

import { ClubVoucherOrderRefundService } from './club-voucher-order-refund.service';
import {
  claimRefundSlot,
  settleRefundTerminal,
} from './club-voucher-order-refund-settlement.helper';

const claimMock = claimRefundSlot as jest.Mock;
const settleMock = settleRefundTerminal as jest.Mock;

describe('ClubVoucherOrderRefundService 退款发起广播', () => {
  const buildOrder = () => ({
    id: 1,
    orderNo: 'VC-1',
    storeId: 42,
    userId: 215,
    status: 'pending',
    refundNo: null,
    usedSessionId: null,
    expiresAt: null,
    paymentChannel: 'wechat',
    paidAmountFen: 1,
    voucherCode: 'CODE1',
  });

  const buildService = () => {
    const order = buildOrder();
    const prisma = {
      clubVoucherOrder: {
        findFirst: jest.fn().mockResolvedValue(order),
        findUnique: jest.fn().mockResolvedValue({
          orderNo: order.orderNo,
          voucherCode: order.voucherCode,
          paidAmountFen: order.paidAmountFen,
          refundAt: new Date('2026-11-28T10:00:00.000Z'),
          refundAmountFen: order.paidAmountFen,
          rejectedAt: null,
          rejectedByStaffName: null,
        }),
      },
    };
    const wechatRefundService = {
      requestRefund: jest
        .fn()
        .mockResolvedValue({ refundId: 'WX1', status: 'SUCCESS' }),
      queryRefund: jest.fn(),
    };
    const realtimeService = {
      publishVoucherOrderStatusChanged: jest.fn(),
    };
    claimMock.mockReset().mockResolvedValue(true);
    settleMock.mockReset().mockResolvedValue(undefined);

    const service = new ClubVoucherOrderRefundService(
      prisma as never,
      wechatRefundService as never,
      realtimeService as never,
    );
    return { service, realtimeService };
  };

  it('占位成功即广播 refunding，随后才广播 refunded', async () => {
    const { service, realtimeService } = buildService();

    await service.refundVoucherOrder({ user: { id: 215 } } as never, 'VC-1');

    const statuses =
      realtimeService.publishVoucherOrderStatusChanged.mock.calls.map(
        ([payload]: [{ status: string }]) => payload.status,
      );
    expect(statuses).toEqual(['refunding', 'refunded']);
    // 处理中广播必须早于落终态：否则商家端整段窗口都显示「未确认」
    const refundingCall =
      realtimeService.publishVoucherOrderStatusChanged.mock
        .invocationCallOrder[0];
    const settleCall = settleMock.mock.invocationCallOrder[0];
    expect(refundingCall).toBeLessThan(settleCall);
  });
});
