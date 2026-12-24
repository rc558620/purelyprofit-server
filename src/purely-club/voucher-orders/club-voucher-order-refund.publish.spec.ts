// 退款发起即广播的回归用例：
// 占位写入后必须立刻推 refunding，否则商家端会停在「未确认」且按钮可点，
// 直到退款落终态才刷成「已退款」——这段窗口是真实可操作风险。
jest.mock('./club-voucher-order-refund-settlement.helper', () => {
  const actual = jest.requireActual<
    typeof import('./club-voucher-order-refund-settlement.helper')
  >('./club-voucher-order-refund-settlement.helper');
  return {
    ...actual,
    claimRefundSlot: jest.fn(),
    releaseRefundSlot: jest.fn(),
    settleRefundTerminal: jest.fn(),
  };
});

import { BadRequestException } from '@nestjs/common';
import { ClubVoucherOrderRefundService } from './club-voucher-order-refund.service';
import {
  claimRefundSlot,
  releaseRefundSlot,
  settleRefundTerminal,
} from './club-voucher-order-refund-settlement.helper';

const claimMock = claimRefundSlot as jest.Mock;
const releaseMock = releaseRefundSlot as jest.Mock;
const settleMock = settleRefundTerminal as jest.Mock;

describe('ClubVoucherOrderRefundService 退款发起广播', () => {
  const buildOrder = (overrides: Record<string, unknown> = {}) => ({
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
    ...overrides,
  });

  const buildService = (overrides: Record<string, unknown> = {}) => {
    const order = buildOrder(overrides);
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
    releaseMock.mockReset().mockResolvedValue(undefined);
    settleMock.mockReset().mockResolvedValue(undefined);

    const service = new ClubVoucherOrderRefundService(
      prisma as never,
      wechatRefundService as never,
      realtimeService as never,
    );
    return { service, realtimeService, wechatRefundService };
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

  it('中断退款查到 NOT_FOUND：用原退款单号补发成功，不释放占位', async () => {
    const { service, wechatRefundService } = buildService({
      refundNo: 'RFVC-1',
    });
    wechatRefundService.queryRefund.mockResolvedValue({
      refundId: '',
      status: 'NOT_FOUND',
    });

    await service.refundVoucherOrder({ user: { id: 215 } } as never, 'VC-1');

    expect(wechatRefundService.requestRefund).toHaveBeenCalledWith({
      storeId: 42,
      orderNo: 'VC-1',
      refundNo: 'RFVC-1',
      totalFen: 1,
      refundFen: 1,
      reason: '用户主动退款',
    });
    expect(releaseMock).not.toHaveBeenCalled();
    // 补发成功已在 startWechatRefundWithClaimedSlot 内落终态，不能再二次落账
    expect(settleMock).toHaveBeenCalledTimes(1);
    expect(settleMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ refundNo: 'RFVC-1' }),
      expect.objectContaining({
        orderId: 1,
        refundNo: 'RFVC-1',
        channel: 'wechat',
        slotClaimed: true,
      }),
    );
  });

  it('补发返回 PROCESSING 后短轮询再次查到 NOT_FOUND 时保持占位', async () => {
    const { service, wechatRefundService } = buildService();
    wechatRefundService.requestRefund.mockResolvedValue({
      refundId: 'WX1',
      status: 'PROCESSING',
    });
    wechatRefundService.queryRefund.mockResolvedValue({
      refundId: '',
      status: 'NOT_FOUND',
    });
    const timeoutSpy = jest.spyOn(global, 'setTimeout').mockImplementation(((
      callback: () => void,
    ) => {
      callback();
      return 0;
    }) as unknown as typeof setTimeout);
    try {
      await expect(
        service.refundVoucherOrder({ user: { id: 215 } } as never, 'VC-1'),
      ).rejects.toBeInstanceOf(BadRequestException);
    } finally {
      timeoutSpy.mockRestore();
    }

    expect(releaseMock).not.toHaveBeenCalled();
    expect(settleMock).not.toHaveBeenCalled();
  });

  it('实付 0 元微信订单退款直接本地落终态，不向微信发 0 分退款', async () => {
    const { service, wechatRefundService } = buildService({
      paidAmountFen: 0,
    });

    await service.refundVoucherOrder({ user: { id: 215 } } as never, 'VC-1');

    expect(wechatRefundService.queryRefund).not.toHaveBeenCalled();
    expect(wechatRefundService.requestRefund).not.toHaveBeenCalled();
    expect(claimMock).not.toHaveBeenCalled();
    expect(releaseMock).not.toHaveBeenCalled();
    expect(settleMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: 1 }),
      expect.objectContaining({
        orderId: 1,
        paidAmountFen: 0,
        channel: 'wechat',
        slotClaimed: false,
      }),
    );
  });

  it('测试模式手动确认支付订单（dev- 交易号）退款直接本地落终态，不调用微信退款', async () => {
    const { service, wechatRefundService } = buildService({
      transactionId: 'dev-VC-1',
    });

    await service.refundVoucherOrder({ user: { id: 215 } } as never, 'VC-1');

    expect(wechatRefundService.queryRefund).not.toHaveBeenCalled();
    expect(wechatRefundService.requestRefund).not.toHaveBeenCalled();
    expect(claimMock).not.toHaveBeenCalled();
    expect(releaseMock).not.toHaveBeenCalled();
    expect(settleMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: 1 }),
      expect.objectContaining({
        orderId: 1,
        channel: 'wechat',
        slotClaimed: false,
      }),
    );
  });

  it('测试模式订单中断退款（已占位）直接本地补齐终态，不再查微信补发', async () => {
    const { service, wechatRefundService } = buildService({
      transactionId: 'dev-VC-1',
      refundNo: 'RFVC-1',
    });

    await service.refundVoucherOrder({ user: { id: 215 } } as never, 'VC-1');

    expect(wechatRefundService.queryRefund).not.toHaveBeenCalled();
    expect(wechatRefundService.requestRefund).not.toHaveBeenCalled();
    expect(releaseMock).not.toHaveBeenCalled();
    expect(settleMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: 1 }),
      expect.objectContaining({
        orderId: 1,
        channel: 'wechat',
        slotClaimed: true,
      }),
    );
  });
});
