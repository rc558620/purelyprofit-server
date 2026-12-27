// 客存 WS 鉴权服务单测：tokenVersion、会话活性、封禁、scope/audience 与 membership
import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { CustodyWsAuthService } from './custody-ws-auth.service';

const CLUB_OPTIONS = {
  allowedScopes: ['purely_club', 'developer'] as const,
  allowedAudiences: ['purely_club', 'developer'] as const,
};

const createService = (overrides: Record<string, unknown> = {}) => {
  const jwtService = {
    verify: jest.fn().mockReturnValue({
      sub: 42,
      phone: '13800138000',
      sessionVersion: 2,
      sid: 'sid-1',
      accountScope: 'purely_club',
      aud: 'purely_club',
      ...overrides,
    }),
  };
  const configService = { get: jest.fn().mockReturnValue(undefined) };
  const authUserCacheService = {
    resolveUser: jest.fn().mockResolvedValue({
      id: 42,
      email: 'club_42@local.test',
      name: '王会员',
    }),
  };
  const authSessionService = {
    getTokenVersion: jest.fn().mockResolvedValue(2),
    isSessionActive: jest.fn().mockResolvedValue(true),
  };
  const authBanGuardService = {
    ensureUserNotBanned: jest.fn().mockResolvedValue(undefined),
  };
  const authMembershipResolverService = {
    resolveAuthenticatedMembership: jest.fn().mockResolvedValue({ storeId: 7 }),
  };
  const service = new CustodyWsAuthService(
    jwtService as never,
    configService as never,
    authUserCacheService as never,
    authSessionService as never,
    authBanGuardService as never,
    authMembershipResolverService as never,
  );
  return {
    service,
    authSessionService,
    authBanGuardService,
    authUserCacheService,
  };
};

describe('CustodyWsAuthService', () => {
  it('合法 C 端活跃会话 token 校验通过，返回权威 userId 与 accountScope', async () => {
    const { service } = createService();
    const result = await service.verifyToken('tok', CLUB_OPTIONS);
    expect(result.userId).toBe(42);
    expect(result.accountScope).toBe('purely_club');
  });

  it('JWT 签名有效但 sessionVersion 落后于服务端版本（换绑/登出）时拒绝', async () => {
    const { service, authSessionService } = createService();
    authSessionService.getTokenVersion.mockResolvedValue(3);

    await expect(service.verifyToken('tok', CLUB_OPTIONS)).rejects.toThrow(
      UnauthorizedException,
    );
  });

  it('sid 已被顶下线（sessionActive=false）时拒绝建连与订阅', async () => {
    const { service, authSessionService } = createService();
    authSessionService.isSessionActive.mockResolvedValue(false);

    await expect(service.verifyToken('tok', CLUB_OPTIONS)).rejects.toThrow(
      /其他设备登录/,
    );
  });

  it('B 端 purely_profit token 不能订阅 C 端会员房间（scope / audience 双重拦截）', async () => {
    const { service } = createService({
      accountScope: 'purely_profit',
      aud: 'purely_profit',
    });

    await expect(service.verifyToken('tok', CLUB_OPTIONS)).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('封禁用户即使 token 未过期也拒绝', async () => {
    const { service, authBanGuardService } = createService();
    authBanGuardService.ensureUserNotBanned.mockRejectedValue(
      new UnauthorizedException('账号已封禁'),
    );

    await expect(service.verifyToken('tok', CLUB_OPTIONS)).rejects.toThrow(
      UnauthorizedException,
    );
  });
});
