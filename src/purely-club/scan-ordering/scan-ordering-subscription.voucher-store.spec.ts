// 团购券订单门店房间订阅单测：按门店业态选择权限集，避免餐饮门店被空间权限误拦或越权放行
import { ForbiddenException } from '@nestjs/common';
import type { Socket } from 'socket.io';
import { ScanOrderingSubscriptionService } from './scan-ordering-subscription.service';
import type { PrismaService } from '../../prisma/prisma.service';
import type { CommerceAccessService } from '../../purely-profit/commerce/commerce-access.service';
import type { ScanOrderingRealtimeService } from './scan-ordering-realtime.service';
import type { ScanOrderingSocketAuthService } from './scan-ordering-socket-auth.service';

const buildHarness = (businessMode: string | null) => {
  const findUnique = jest
    .fn()
    .mockResolvedValue(businessMode === null ? null : { businessMode });
  const ensureCanAccess = jest.fn().mockResolvedValue(undefined);
  const join = jest.fn().mockResolvedValue(undefined);
  const subscriptionService = new ScanOrderingSubscriptionService(
    { store: { findUnique } } as unknown as PrismaService,
    {
      ensureCanAccessStoreWithAnyPermission: ensureCanAccess,
    } as unknown as CommerceAccessService,
    {
      voucherOrderStoreRoom: jest.fn(
        (storeId: number) => `voucher-store:${storeId}`,
      ),
    } as unknown as ScanOrderingRealtimeService,
    {
      identityOf: jest.fn(() => ({
        userId: 1,
        currentMembership: { storeId: 10 },
      })),
      toAuthenticatedUser: jest.fn(() => ({ id: 1 })),
    } as unknown as ScanOrderingSocketAuthService,
  );
  const client = { id: 'socket-1', join } as unknown as Socket;
  return { subscriptionService, ensureCanAccess, join, client };
};

describe('ScanOrderingSubscriptionService subscribeVoucherStore', () => {
  it('餐饮门店基于 scan-ordering:view 校验并加入门店房间', async () => {
    const { subscriptionService, ensureCanAccess, join, client } =
      buildHarness('catering');

    const result = await subscriptionService.subscribeVoucherStore(client, {
      storeId: 10,
    });

    expect(ensureCanAccess).toHaveBeenCalledWith(
      { id: 1 },
      10,
      ['scan-ordering:view'],
      '无权订阅该门店团购券订单',
    );
    expect(join).toHaveBeenCalledWith('voucher-store:10');
    expect(result).toEqual({
      room: 'voucher-store:10',
      storeId: 10,
    });
  });

  it('非餐饮门店保持 space:view / operation-entry:create 口径', async () => {
    const { subscriptionService, ensureCanAccess, client } =
      buildHarness('general');

    await subscriptionService.subscribeVoucherStore(client, { storeId: 10 });

    expect(ensureCanAccess).toHaveBeenCalledWith(
      { id: 1 },
      10,
      ['space:view', 'operation-entry:create'],
      '无权订阅该门店团购券订单',
    );
  });

  it('门店缺失或业态为空时拒绝订阅且不入房', async () => {
    const { subscriptionService, ensureCanAccess, join, client } =
      buildHarness(null);

    await expect(
      subscriptionService.subscribeVoucherStore(client, { storeId: 10 }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(ensureCanAccess).not.toHaveBeenCalled();
    expect(join).not.toHaveBeenCalled();
  });
});
