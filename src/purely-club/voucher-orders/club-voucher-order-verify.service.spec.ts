// 团购券用户自核销回归：餐饮与非餐饮均允许用户端自核销，条件更新带绑定互斥并广播商家端实时刷新。
import type { PrismaService } from '../../prisma/prisma.service';
import type { ScanOrderingRealtimeService } from '../scan-ordering/scan-ordering-realtime.service';
import { ClubVoucherOrderVerifyService } from './club-voucher-order-verify.service';

const FUTURE = new Date(Date.now() + 24 * 60 * 60 * 1000);

const buildOrder = (overrides: Record<string, unknown> = {}) => ({
  id: 1,
  orderNo: 'VO1',
  storeId: 11,
  voucherCode: 'VC1',
  status: 'pending',
  verifyAt: null,
  expiresAt: FUTURE,
  usage: 'space',
  refundNo: null,
  ...overrides,
});

describe('ClubVoucherOrderVerifyService', () => {
  const prisma = {
    clubVoucherOrder: {
      findFirst: jest.fn(),
      updateMany: jest.fn(),
    },
  };
  const realtimeService = {
    publishVoucherOrderStatusChanged: jest.fn(),
  };
  let service: ClubVoucherOrderVerifyService;

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.clubVoucherOrder.updateMany.mockResolvedValue({ count: 1 });
    service = new ClubVoucherOrderVerifyService(
      prisma as unknown as PrismaService,
      realtimeService as unknown as ScanOrderingRealtimeService,
    );
  });

  it('餐饮固定套餐券允许顾客自助核销并广播状态变更', async () => {
    prisma.clubVoucherOrder.findFirst.mockResolvedValue(
      buildOrder({ usage: 'scan_ordering' }),
    );

    const result = await service.verifyVoucherOrder(
      { user: { id: 201 } } as never,
      'VO1',
    );

    expect(prisma.clubVoucherOrder.updateMany).toHaveBeenCalledWith({
      where: {
        id: 1,
        status: 'pending',
        refundNo: null,
        usedScanOrderId: null,
      },
      data: { status: 'used', verifyAt: expect.any(Date) },
    });
    expect(result).toMatchObject({ orderNo: 'VO1', status: 'used' });
    expect(
      realtimeService.publishVoucherOrderStatusChanged,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        storeId: 11,
        orderNo: 'VO1',
        status: 'used',
      }),
    );
  });

  it('餐饮券已使用状态幂等返回（不重复更新）', async () => {
    prisma.clubVoucherOrder.findFirst.mockResolvedValue(
      buildOrder({ usage: 'scan_ordering', status: 'used' }),
    );

    const result = await service.verifyVoucherOrder(
      { user: { id: 201 } } as never,
      'VO1',
    );

    expect(result).toMatchObject({ orderNo: 'VO1', status: 'used' });
    expect(prisma.clubVoucherOrder.updateMany).not.toHaveBeenCalled();
  });

  it('顾客已自核销但未履约且已过期的 used 券：再次核销按过期拒绝而非幂等成功', async () => {
    prisma.clubVoucherOrder.findFirst.mockResolvedValue(
      buildOrder({
        usage: 'scan_ordering',
        status: 'used',
        verifyAt: new Date(Date.now() - 2_000),
        usedAt: null,
        usedSessionId: null,
        usedScanOrderId: null,
        expiresAt: new Date(Date.now() - 1_000),
      }),
    );

    await expect(
      service.verifyVoucherOrder({ user: { id: 201 } } as never, 'VO1'),
    ).rejects.toThrow('团购券已过期');
    expect(prisma.clubVoucherOrder.updateMany).not.toHaveBeenCalled();
  });

  it('空间券自核销条件更新带 usedScanOrderId=null 互斥条件', async () => {
    prisma.clubVoucherOrder.findFirst.mockResolvedValue(buildOrder());

    const result = await service.verifyVoucherOrder(
      { user: { id: 201 } } as never,
      'VO1',
    );

    expect(prisma.clubVoucherOrder.updateMany).toHaveBeenCalledWith({
      where: {
        id: 1,
        status: 'pending',
        refundNo: null,
        usedScanOrderId: null,
      },
      data: { status: 'used', verifyAt: expect.any(Date) },
    });
    expect(result).toMatchObject({ orderNo: 'VO1', status: 'used' });
    expect(
      realtimeService.publishVoucherOrderStatusChanged,
    ).toHaveBeenCalledWith(
      expect.objectContaining({ orderNo: 'VO1', status: 'used' }),
    );
  });
});
