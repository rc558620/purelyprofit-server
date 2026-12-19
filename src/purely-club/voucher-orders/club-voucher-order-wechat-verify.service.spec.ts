// 团购券未支付订单取消释放：仅本人未支付单可关单释放，已终结订单不重复处理
import type { PrismaService } from '../../prisma/prisma.service';
import type { ClubWechatVerifyService } from '../payments/club-wechat-verify.service';
import type { ClubWechatTransactionService } from '../payments/club-wechat-transaction.service';
import type { ClubVoucherOrderPaymentService } from './club-voucher-order-payment.service';
import { ClubVoucherOrderWechatVerifyService } from './club-voucher-order-wechat-verify.service';

describe('ClubVoucherOrderWechatVerifyService.cancelUnpaidForUser', () => {
  const prisma = {
    clubVoucherOrder: { findFirst: jest.fn() },
  };
  const wechatVerifyService = { confirmPaidOnWechat: jest.fn() };
  const wechatTransactionService = { closeOrder: jest.fn() };
  const paymentService = { confirmOrderPaidByCallback: jest.fn() };

  let service: ClubVoucherOrderWechatVerifyService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new ClubVoucherOrderWechatVerifyService(
      prisma as unknown as PrismaService,
      wechatVerifyService as unknown as ClubWechatVerifyService,
      wechatTransactionService as unknown as ClubWechatTransactionService,
      paymentService as unknown as ClubVoucherOrderPaymentService,
    );
  });

  it('订单不存在或不属于本人时返回不存在错误', async () => {
    prisma.clubVoucherOrder.findFirst.mockResolvedValue(null);

    await expect(
      service.cancelUnpaidForUser(7, 'VC20261217000001'),
    ).rejects.toThrow('团购券订单不存在');
    expect(prisma.clubVoucherOrder.findFirst).toHaveBeenCalledWith({
      where: { orderNo: 'VC20261217000001', userId: 7 },
      select: { orderNo: true, status: true },
    });
  });

  it('订单已支付或已终结时不重复释放', async () => {
    prisma.clubVoucherOrder.findFirst.mockResolvedValue({
      orderNo: 'VC20261217000002',
      status: 'pending',
    });
    const releaseSpy = jest
      .spyOn(service, 'closeAndReleaseUnpaid')
      .mockResolvedValue(true);

    await expect(
      service.cancelUnpaidForUser(7, 'VC20261217000002'),
    ).resolves.toEqual({
      orderNo: 'VC20261217000002',
      released: false,
      status: 'pending',
    });
    expect(releaseSpy).not.toHaveBeenCalled();
  });

  it('本人未支付订单关闭微信侧交易并释放预留，返回最新状态', async () => {
    prisma.clubVoucherOrder.findFirst
      .mockResolvedValueOnce({
        orderNo: 'VC20261217000003',
        status: 'unpaid',
      })
      .mockResolvedValueOnce({ status: 'expired' });
    const releaseSpy = jest
      .spyOn(service, 'closeAndReleaseUnpaid')
      .mockResolvedValue(true);

    await expect(
      service.cancelUnpaidForUser(7, 'VC20261217000003'),
    ).resolves.toEqual({
      orderNo: 'VC20261217000003',
      released: true,
      status: 'expired',
    });
    expect(releaseSpy).toHaveBeenCalledWith('VC20261217000003');
  });

  it('关单发现原单已付款并补落账时返回已支付状态且不释放', async () => {
    prisma.clubVoucherOrder.findFirst
      .mockResolvedValueOnce({
        orderNo: 'VC20261217000004',
        status: 'unpaid',
      })
      .mockResolvedValueOnce({ status: 'pending' });
    jest.spyOn(service, 'closeAndReleaseUnpaid').mockResolvedValue(false);

    await expect(
      service.cancelUnpaidForUser(7, 'VC20261217000004'),
    ).resolves.toEqual({
      orderNo: 'VC20261217000004',
      released: false,
      status: 'pending',
    });
  });
});
