// 中断退款收敛：查单结果 → 落终态 / 释放占位 / 人工介入 的回归用例
jest.mock('./club-voucher-order-refund-settlement.helper', () => ({
  REFUNDABLE_STATUSES: ['pending', 'used'],
  settleRefundTerminal: jest.fn(),
  releaseRefundSlot: jest.fn(),
}));

import { BadRequestException } from '@nestjs/common';
import { ClubVoucherRefundConvergenceService } from './club-voucher-refund-convergence.service';
import {
  releaseRefundSlot,
  settleRefundTerminal,
} from './club-voucher-order-refund-settlement.helper';

const settleMock = settleRefundTerminal as jest.Mock;
const releaseMock = releaseRefundSlot as jest.Mock;

describe('ClubVoucherRefundConvergenceService', () => {
  const buildOrder = (overrides?: Record<string, unknown>) => ({
    id: 221,
    orderNo: 'VC221',
    storeId: 42,
    status: 'pending',
    refundNo: 'RFVC221',
    paymentChannel: 'wechat',
    paidAmountFen: 1,
    ...overrides,
  });

  const buildService = (options?: {
    order?: Record<string, unknown> | null;
    channelStatus?: string;
    settleError?: Error;
  }) => {
    const order = options?.order === undefined ? buildOrder() : options.order;
    const prisma = {
      clubVoucherOrder: {
        findUnique: jest
          .fn()
          .mockResolvedValueOnce(order)
          .mockResolvedValueOnce({
            orderNo: 'VC221',
            voucherCode: 'CODE221',
            refundAt: new Date('2026-11-28T12:00:00.000Z'),
          }),
        findFirst: jest.fn().mockResolvedValue(order),
      },
    };
    const wechatRefundService = {
      queryRefund: jest.fn().mockResolvedValue({
        refundId: 'WX221',
        status: options?.channelStatus ?? 'SUCCESS',
      }),
    };
    const realtimeService = {
      publishVoucherOrderStatusChanged: jest.fn(),
    };
    settleMock.mockReset();
    releaseMock.mockReset();
    if (options?.settleError) {
      settleMock.mockRejectedValue(options.settleError);
    } else {
      settleMock.mockResolvedValue(undefined);
    }

    const service = new ClubVoucherRefundConvergenceService(
      prisma as never,
      wechatRefundService as never,
      realtimeService as never,
    );
    return { service, prisma, wechatRefundService, realtimeService };
  };

  it('SUCCESS → 落终态（带 refund_no 前置条件）并广播，商家端即时收敛', async () => {
    const { service, realtimeService } = buildService();

    const outcome = await service.reconcileInterruptedRefund(221);

    expect(outcome).toBe('settled');
    expect(settleMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: 221, refundNo: 'RFVC221' }),
      expect.objectContaining({
        orderId: 221,
        channel: 'wechat',
        slotClaimed: true,
      }),
    );
    expect(
      realtimeService.publishVoucherOrderStatusChanged,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        storeId: 42,
        orderNo: 'VC221',
        status: 'refunded',
      }),
    );
  });

  it('PROCESSING → 保持占位，不落终态也不释放', async () => {
    const { service } = buildService({ channelStatus: 'PROCESSING' });

    const outcome = await service.reconcileInterruptedRefund(221);

    expect(outcome).toBe('processing');
    expect(settleMock).not.toHaveBeenCalled();
    expect(releaseMock).not.toHaveBeenCalled();
  });

  it('ABNORMAL → 保留占位交人工（绝不释放，避免钱券两失）', async () => {
    const { service } = buildService({ channelStatus: 'ABNORMAL' });

    const outcome = await service.reconcileInterruptedRefund(221);

    expect(outcome).toBe('manual');
    expect(settleMock).not.toHaveBeenCalled();
    expect(releaseMock).not.toHaveBeenCalled();
  });

  it('CLOSED / NOT_FOUND → 确认未出款，释放占位并广播回可操作', async () => {
    const { service, realtimeService } = buildService({
      channelStatus: 'CLOSED',
    });

    const outcome = await service.reconcileInterruptedRefund(221);

    expect(outcome).toBe('released');
    expect(releaseMock).toHaveBeenCalledWith(expect.anything(), 221, 'RFVC221');
    // 只清 refund_no 不广播，商家端与 C 端会一直停在「退款处理中」
    expect(
      realtimeService.publishVoucherOrderStatusChanged,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        storeId: 42,
        orderNo: 'VC221',
        status: 'pending',
      }),
    );
  });

  it('已核销未开台的订单释放占位后广播 used，不能把已用的券画回可核销', async () => {
    const { service, realtimeService } = buildService({
      order: buildOrder({ status: 'used' }),
      channelStatus: 'CLOSED',
    });

    await service.reconcileInterruptedRefund(221);

    expect(
      realtimeService.publishVoucherOrderStatusChanged,
    ).toHaveBeenCalledWith(
      expect.objectContaining({ orderNo: 'VC221', status: 'used' }),
    );
  });

  it('UNKNOWN → 按处理中等（不能把未确认当成没退）', async () => {
    const { service } = buildService({ channelStatus: 'UNKNOWN' });

    expect(await service.reconcileInterruptedRefund(221)).toBe('processing');
    expect(releaseMock).not.toHaveBeenCalled();
  });

  it('并发抢占（落库 count=0）视为已被其它链路收敛，不抛错', async () => {
    const { service } = buildService({
      settleError: new BadRequestException('处理中'),
    });

    expect(await service.reconcileInterruptedRefund(221)).toBe('skipped');
  });

  it('无 refund_no / 非可退状态 → skipped，不查渠道', async () => {
    const noSlot = buildService({ order: buildOrder({ refundNo: null }) });
    expect(await noSlot.service.reconcileInterruptedRefund(221)).toBe(
      'skipped',
    );
    expect(noSlot.wechatRefundService.queryRefund).not.toHaveBeenCalled();

    const refunded = buildService({
      order: buildOrder({ status: 'refunded' }),
    });
    expect(await refunded.service.reconcileInterruptedRefund(221)).toBe(
      'skipped',
    );
    expect(refunded.wechatRefundService.queryRefund).not.toHaveBeenCalled();
  });

  describe('applyRefundNotify', () => {
    it('已退款订单幂等返回 settled，不重复回补', async () => {
      const { service } = buildService({
        order: buildOrder({ status: 'refunded' }),
      });

      expect(
        await service.applyRefundNotify({
          refundNo: 'RFVC221',
          refundStatus: 'SUCCESS',
        }),
      ).toBe('settled');
      expect(settleMock).not.toHaveBeenCalled();
    });

    it('CLOSED 释放占位并广播，ABNORMAL 保留占位', async () => {
      const closed = buildService();
      expect(
        await closed.service.applyRefundNotify({
          refundNo: 'RFVC221',
          refundStatus: 'CLOSED',
        }),
      ).toBe('released');
      expect(releaseMock).toHaveBeenCalledTimes(1);
      // 回调链路同样必须广播：已打开的页面靠这条事件才能把「退款处理中」翻掉
      expect(
        closed.realtimeService.publishVoucherOrderStatusChanged,
      ).toHaveBeenCalledWith(
        expect.objectContaining({ orderNo: 'VC221', status: 'pending' }),
      );

      // buildService 会重置桩函数，因此这里断言的是 ABNORMAL 单独一次调用的行为
      const abnormal = buildService();
      expect(
        await abnormal.service.applyRefundNotify({
          refundNo: 'RFVC221',
          refundStatus: 'ABNORMAL',
        }),
      ).toBe('manual');
      expect(releaseMock).not.toHaveBeenCalled();
    });
  });
});
