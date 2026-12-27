// 客存 Socket.IO 网关单测：订阅会话复核、产品线 scope、换房先退旧房、失败不残留旧房
import {
  BadRequestException,
  ForbiddenException,
  UnauthorizedException,
} from '@nestjs/common';
import { CustodyGateway } from './custody.gateway';

const buildClient = () => ({
  id: 'socket-1',
  data: { token: 'tok-1' } as Record<string, unknown>,
  handshake: { auth: { token: 'tok-1' }, headers: {} },
  join: jest.fn().mockResolvedValue(undefined),
  leave: jest.fn().mockResolvedValue(undefined),
  on: jest.fn(),
  disconnect: jest.fn(),
});

const createGateway = (overrides: { scope?: string } = {}) => {
  const verifiedIdentity = {
    userId: 42,
    email: 'u@local.test',
    phone: '13800138000',
    name: '用户',
    accountScope: overrides.scope ?? 'purely_profit',
    currentMembership: { storeId: 7 },
    payload: { sub: 42, phone: '13800138000' },
  };
  const wsAuthService = {
    verifyToken: jest.fn().mockResolvedValue(verifiedIdentity),
    toAuthenticatedUser: jest.fn().mockReturnValue({ id: 42 }),
  };
  const commerceAccessService = {
    ensureCanAccessStoreWithAnyPermission: jest
      .fn()
      .mockResolvedValue(undefined),
  };
  const prisma = {
    member: { findFirst: jest.fn().mockResolvedValue({ id: 303 }) },
  };
  const realtimeService = {
    storeRoom: (storeId: number) => `custody:store:${storeId}`,
    memberRoom: (memberId: number) => `custody:member:${memberId}`,
    bindNamespace: jest.fn(),
  };
  const gateway = new CustodyGateway(
    prisma as never,
    commerceAccessService as never,
    wsAuthService as never,
    realtimeService as never,
  );
  return {
    gateway,
    wsAuthService,
    commerceAccessService,
    prisma,
    verifiedIdentity,
  };
};

describe('CustodyGateway 订阅隔离与权限', () => {
  it('B 端先订店 7 再切店 8：离开旧门店房间后加入新房，不再双房并存', async () => {
    const { gateway } = createGateway();
    const client = buildClient();

    await gateway.subscribeCustodyStore(client as never, { storeId: 7 });
    await gateway.subscribeCustodyStore(client as never, { storeId: 8 });

    expect(client.leave).toHaveBeenCalledWith('custody:store:7');
    expect(client.join).toHaveBeenLastCalledWith('custody:store:8');
    expect(client.data.custodyStoreRoom).toBe('custody:store:8');
  });

  it('切到店 8 权限不足抛错时退出旧店 7 房间，避免前端已切店却仍收旧店事件', async () => {
    const { gateway, commerceAccessService } = createGateway();
    const client = buildClient();

    await gateway.subscribeCustodyStore(client as never, { storeId: 7 });
    commerceAccessService.ensureCanAccessStoreWithAnyPermission.mockRejectedValue(
      new ForbiddenException('无权订阅该门店客存'),
    );

    await expect(
      gateway.subscribeCustodyStore(client as never, { storeId: 8 }),
    ).rejects.toThrow(ForbiddenException);
    expect(client.leave).toHaveBeenCalledWith('custody:store:7');
    expect(client.data.custodyStoreRoom).toBeUndefined();
  });

  it('C 端在目标店无会员档案时退出旧会员房间并抛 BadRequestException', async () => {
    const { gateway, prisma } = createGateway({ scope: 'purely_club' });
    const client = buildClient();

    await gateway.subscribeCustodyMember(client as never, { storeId: 1 });
    expect(client.data.custodyMemberRoom).toBe('custody:member:303');

    prisma.member.findFirst.mockResolvedValue(null);
    await expect(
      gateway.subscribeCustodyMember(client as never, { storeId: 2 }),
    ).rejects.toThrow(BadRequestException);
    expect(client.leave).toHaveBeenCalledWith('custody:member:303');
    expect(client.data.custodyMemberRoom).toBeUndefined();
  });

  it('会话在连接期间被顶下线：订阅前复核失败，清退所有已加入房间并抛 UnauthorizedException', async () => {
    const { gateway, wsAuthService } = createGateway();
    const client = buildClient();
    await gateway.subscribeCustodyStore(client as never, { storeId: 7 });

    wsAuthService.verifyToken.mockRejectedValue(
      new UnauthorizedException('会话已失效'),
    );

    await expect(
      gateway.subscribeCustodyStore(client as never, { storeId: 8 }),
    ).rejects.toThrow(UnauthorizedException);
    expect(client.leave).toHaveBeenCalledWith('custody:store:7');
    expect(client.join).not.toHaveBeenCalledWith('custody:store:8');
  });

  it('purely_club token 不可订阅 B 端门店房间（产品线隔离）', async () => {
    const { gateway } = createGateway({ scope: 'purely_club' });
    await expect(
      gateway.subscribeCustodyStore(buildClient() as never, { storeId: 7 }),
    ).rejects.toThrow(ForbiddenException);
  });
});
