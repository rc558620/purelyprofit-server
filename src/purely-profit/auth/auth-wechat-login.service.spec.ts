import { UnauthorizedException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuthWechatLoginService } from './auth-wechat-login.service';

const buildP2002 = (): Prisma.PrismaClientKnownRequestError =>
  Object.assign(Object.create(Prisma.PrismaClientKnownRequestError.prototype), {
    code: 'P2002',
    message: 'Unique constraint failed',
  }) as Prisma.PrismaClientKnownRequestError;

describe('AuthWechatLoginService – 静默登录与冲突回归', () => {
  const lookup = {
    findUserByWechatOpenid: jest.fn(),
    findUserByPhone: jest.fn(),
    findUserByWechatPhone: jest.fn(),
    assertPhoneNotRegisteredInOtherScope: jest.fn(),
  };
  const profile = {
    updateWechatProfile: jest.fn(),
    updateWechatPhone: jest.fn(),
    bindWechatToUser: jest.fn(),
  };
  const banGuard = {
    ensureUserNotBanned: jest.fn(),
  };
  const password = {
    createUserFromWechat: jest.fn(),
  };
  const session = {
    signToken: jest.fn(),
  };

  let service: AuthWechatLoginService;

  beforeEach(() => {
    jest.clearAllMocks();
    banGuard.ensureUserNotBanned.mockResolvedValue(undefined);
    profile.updateWechatProfile.mockResolvedValue(undefined);
    profile.updateWechatPhone.mockResolvedValue(undefined);
    lookup.findUserByWechatPhone.mockResolvedValue(null);
    session.signToken.mockImplementation((userId: number, ids) =>
      Promise.resolve({
        access_token: 'at',
        refresh_token: 'rt',
        expires_in: 604800,
        userId,
        ...ids,
      }),
    );
    service = new AuthWechatLoginService(
      lookup as never,
      profile as never,
      banGuard as never,
      password as never,
      session as never,
    );
  });

  it('纯静默登录携带 unionid 但库内一致时：不写资料、不清缓存，正常签发 token', async () => {
    lookup.findUserByWechatOpenid.mockResolvedValue({
      id: 7,
      email: 'club_wechat_o1@purelyprofit.local',
      password: 'hash',
      phone: 'club_wechat:o1',
      wechatUnionid: 'union-same',
      accountScope: 'purely_club',
    });

    const result = await service.wechatLogin({
      openid: 'o1',
      unionid: 'union-same',
      productScope: 'purely_club',
    });

    expect(profile.updateWechatProfile).not.toHaveBeenCalled();
    expect(profile.updateWechatPhone).not.toHaveBeenCalled();
    expect(result.userId).toBe(7);
    expect(banGuard.ensureUserNotBanned).toHaveBeenCalledWith(7);
  });

  it('纯静默登录且 unionid 为空：不触发资料更新', async () => {
    lookup.findUserByWechatOpenid.mockResolvedValue({
      id: 7,
      email: 'e',
      password: 'hash',
      phone: '13800138000',
      wechatUnionid: null,
      accountScope: 'purely_club',
    });

    await service.wechatLogin({
      openid: 'o1',
      productScope: 'purely_club',
    });

    expect(profile.updateWechatProfile).not.toHaveBeenCalled();
  });

  it('已存在用户被判定封禁时：在写资料之前就拒绝登录', async () => {
    lookup.findUserByWechatOpenid.mockResolvedValue({
      id: 7,
      email: 'e',
      password: 'hash',
      phone: '13800138000',
      wechatUnionid: null,
      accountScope: 'purely_club',
    });
    banGuard.ensureUserNotBanned.mockRejectedValue(
      new UnauthorizedException('账号已被封禁'),
    );

    await expect(
      service.wechatLogin({
        openid: 'o1',
        nickname: '新昵称',
        productScope: 'purely_club',
      }),
    ).rejects.toBeInstanceOf(UnauthorizedException);

    expect(profile.updateWechatProfile).not.toHaveBeenCalled();
    expect(session.signToken).not.toHaveBeenCalled();
  });

  it('新建用户撞 wechat_unionid 唯一索引（openid 查不到）：去掉 unionid 降级重试成功', async () => {
    lookup.findUserByWechatOpenid.mockResolvedValue(null);
    password.createUserFromWechat
      .mockRejectedValueOnce(buildP2002())
      .mockResolvedValueOnce({
        id: 99,
        email: 'club_wechat_new_openid@purelyprofit.local',
      });

    const result = await service.wechatLogin({
      openid: 'new_openid',
      unionid: 'union-held-by-old-account',
      productScope: 'purely_club',
    });

    expect(result.userId).toBe(99);
    expect(password.createUserFromWechat).toHaveBeenCalledTimes(2);
    expect(password.createUserFromWechat.mock.calls[1][0]).toEqual(
      expect.objectContaining({
        openid: 'new_openid',
        unionid: undefined,
      }),
    );
    expect(session.signToken).toHaveBeenCalledWith(
      99,
      expect.objectContaining({
        phone: 'club_wechat:new_openid',
        accountScope: 'purely_club',
      }),
    );
  });

  it('并发同 openid 首登撞 P2002：按 openid 回查到已创建账号后直接登录，不再重试创建', async () => {
    lookup.findUserByWechatOpenid
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        id: 88,
        email: 'club_wechat_o_concurrent@purelyprofit.local',
        password: 'hash',
        phone: 'club_wechat:o_concurrent',
        accountScope: 'purely_club',
      });
    password.createUserFromWechat.mockRejectedValueOnce(buildP2002());

    const result = await service.wechatLogin({
      openid: 'o_concurrent',
      unionid: 'u_concurrent',
      productScope: 'purely_club',
    });

    expect(result.userId).toBe(88);
    expect(password.createUserFromWechat).toHaveBeenCalledTimes(1);
  });

  it('safeUpdateWechatPhone 因手机号被占用跳过时，JWT phone 不切换到冲突手机号', async () => {
    lookup.findUserByWechatOpenid.mockResolvedValue({
      id: 7,
      email: 'e',
      password: 'hash',
      phone: 'club_wechat:o1',
      accountScope: 'purely_club',
    });
    lookup.findUserByWechatPhone.mockResolvedValue({
      id: 999,
      email: 'other@purelyprofit.local',
    });

    await service.wechatLogin({
      openid: 'o1',
      phone: '13800138000',
      productScope: 'purely_club',
    });

    expect(profile.updateWechatPhone).not.toHaveBeenCalled();
    expect(session.signToken).toHaveBeenCalledWith(
      7,
      expect.objectContaining({ phone: 'club_wechat:o1' }),
    );
  });
});
