import {
  InternalServerErrorException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { RedisLockService } from '../../redis/redis-lock.service';
import { RedisService } from '../../redis/redis.service';
import { ClubWechatAccessTokenService } from './club-wechat-access-token.service';
import { ClubWechatAuthService } from './club-wechat-auth.service';

/** 微信 getPhoneNumber 的成功响应体 */
const PHONE_OK = {
  errcode: 0,
  phone_info: { phoneNumber: '+8613', purePhoneNumber: '138' },
};

const CACHE_KEY = 'club:wechat:access_token:wx-app-id';

describe('ClubWechatAuthService & ClubWechatAccessTokenService', () => {
  let service: ClubWechatAuthService;

  const configService = {
    get: jest.fn((key: string) => {
      if (key === 'wechat.appId') return 'wx-app-id';
      if (key === 'wechat.appSecret') return 'wx-app-secret';
      return undefined;
    }),
  };
  const redisService = {
    get: jest.fn(),
    set: jest.fn(),
    del: jest.fn(),
  };
  const redisLockService = {
    acquireLock: jest.fn(),
    releaseLock: jest.fn(),
  };

  /** 按顺序返回预设响应体的 fetch 替身 */
  const mockFetch = (...payloads: unknown[]): jest.Mock => {
    const fetchMock = jest.fn();
    for (const payload of payloads) {
      fetchMock.mockResolvedValueOnce({
        json: () => Promise.resolve(payload),
      });
    }
    jest.spyOn(globalThis, 'fetch').mockImplementation(fetchMock);
    return fetchMock;
  };

  const calledUrls = (fetchMock: jest.Mock): string[] =>
    fetchMock.mock.calls.map((call) => String(call[0]));

  const mockStatefulTokenCache = (
    store: Record<string, string | undefined>,
  ): void => {
    redisService.get.mockImplementation((key: string) =>
      Promise.resolve(store[key] ?? null),
    );
    redisService.set.mockImplementation((key: string, val: string) => {
      store[key] = val;
      return Promise.resolve('OK');
    });
    redisService.del.mockImplementation((key: string) => {
      delete store[key];
      return Promise.resolve(1);
    });
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    redisService.get.mockResolvedValue(null);
    redisService.set.mockResolvedValue(undefined);
    redisService.del.mockResolvedValue(1);
    redisLockService.acquireLock.mockResolvedValue({
      resource: 'club-wechat-access-token:refresh:wx-app-id',
      token: 'token-1',
      key: 'distributed-lock:club-wechat-access-token:refresh:wx-app-id',
    });
    redisLockService.releaseLock.mockResolvedValue(undefined);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ClubWechatAuthService,
        ClubWechatAccessTokenService,
        { provide: ConfigService, useValue: configService },
        { provide: RedisService, useValue: redisService },
        { provide: RedisLockService, useValue: redisLockService },
      ],
    }).compile();
    service = module.get(ClubWechatAuthService);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('缓存命中时直接用缓存 token，不请求 cgi-bin/token', async () => {
    redisService.get.mockResolvedValue('cached-token');
    const fetchMock = mockFetch(PHONE_OK);

    await service.getPhoneNumber('code');

    const urls = calledUrls(fetchMock);
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain('access_token=cached-token');
    expect(urls[0]).not.toContain('cgi-bin/token');
    expect(redisService.set).not.toHaveBeenCalled();
  });

  it('未命中且抢到租约时只换一次 token 并写回既有缓存 key', async () => {
    const fetchMock = mockFetch({ access_token: 'fresh-token' }, PHONE_OK);

    await service.getPhoneNumber('code');

    const urls = calledUrls(fetchMock);
    expect(urls[0]).toContain('cgi-bin/token');
    expect(urls[1]).toContain('access_token=fresh-token');
    expect(redisService.set).toHaveBeenCalledWith(
      CACHE_KEY,
      'fresh-token',
      6900,
    );
    expect(redisLockService.releaseLock).toHaveBeenCalled();
  });

  it('抢不到租约时等待其他 worker 写入的 token，不重复换取', async () => {
    redisLockService.acquireLock.mockResolvedValue(null);
    redisService.get
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce('waited-token');
    const fetchMock = mockFetch(PHONE_OK);

    await service.getPhoneNumber('code');

    const urls = calledUrls(fetchMock);
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain('access_token=waited-token');
    expect(redisService.set).not.toHaveBeenCalled();
  });

  it('Redis 读异常时按未命中处理并直连微信', async () => {
    redisService.get.mockRejectedValue(new Error('redis down'));
    const fetchMock = mockFetch({ access_token: 'fallback' }, PHONE_OK);

    await expect(service.getPhoneNumber('code')).resolves.toEqual({
      phoneNumber: '+8613',
      purePhoneNumber: '138',
    });
    expect(calledUrls(fetchMock)[0]).toContain('cgi-bin/token');
  });

  it('锁异常时仍能直连微信换取 token（登录链路不得失败）', async () => {
    redisLockService.acquireLock.mockRejectedValue(new Error('redis down'));
    const fetchMock = mockFetch({ access_token: 'fallback' }, PHONE_OK);

    await expect(service.getPhoneNumber('code')).resolves.toEqual({
      phoneNumber: '+8613',
      purePhoneNumber: '138',
    });
    expect(calledUrls(fetchMock)[1]).toContain('access_token=fallback');
  });

  it('微信未返回 token 时抛 500，且不写缓存', async () => {
    mockFetch({ errcode: 40013, errmsg: 'invalid appid' });

    await expect(service.getPhoneNumber('code')).rejects.toBeInstanceOf(
      InternalServerErrorException,
    );
    expect(redisService.set).not.toHaveBeenCalled();
  });

  it('缓存 access_token 失效（40001）时清缓存换 token 重试一次并成功', async () => {
    const store: Record<string, string | undefined> = {
      [CACHE_KEY]: 'stale-cached-token',
    };
    mockStatefulTokenCache(store);

    const fetchMock = mockFetch(
      { errcode: 40001, errmsg: 'invalid credential' },
      { access_token: 'refreshed-token', expires_in: 7200 },
      PHONE_OK,
    );

    await expect(service.getPhoneNumber('valid-phone-code')).resolves.toEqual({
      phoneNumber: '+8613',
      purePhoneNumber: '138',
    });

    expect(redisService.del).toHaveBeenCalledWith(CACHE_KEY);
    const urls = calledUrls(fetchMock);
    expect(urls).toHaveLength(3);
    expect(urls[0]).toContain('access_token=stale-cached-token');
    expect(urls[1]).toContain('cgi-bin/token');
    expect(urls[2]).toContain('access_token=refreshed-token');
  });

  it('刷新后 access_token 仍 40001 时抛 500（服务端凭据问题），不误报 401 手机号凭证无效', async () => {
    const store: Record<string, string | undefined> = {
      [CACHE_KEY]: 'stale-cached-token',
    };
    mockStatefulTokenCache(store);
    const fetchMock = mockFetch(
      { errcode: 40001, errmsg: 'invalid credential' },
      { access_token: 'another-bad-token' },
      { errcode: 40014, errmsg: 'invalid access_token' },
    );

    await expect(
      service.getPhoneNumber('valid-phone-code'),
    ).rejects.toBeInstanceOf(InternalServerErrorException);
    expect(calledUrls(fetchMock)).toHaveLength(3);
    expect(calledUrls(fetchMock)[2]).toContain(
      'access_token=another-bad-token',
    );
  });

  it('手机号 phoneCode 无效（40029 / 40163）返回 401，而不是 500', async () => {
    redisService.get.mockResolvedValue('cached-token');
    mockFetch(
      { errcode: 40029, errmsg: 'invalid code' },
      { errcode: 40163, errmsg: 'code been used' },
    );

    await expect(service.getPhoneNumber('bad-1')).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    await expect(service.getPhoneNumber('bad-2')).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('Redis 完全宕机（get/set/锁全部失败）时直接回源成功且不做空轮询', async () => {
    redisService.get.mockRejectedValue(new Error('Redis down'));
    redisService.set.mockRejectedValue(new Error('Redis down'));
    redisLockService.acquireLock.mockRejectedValue(new Error('Redis down'));

    const fetchMock = mockFetch(
      { access_token: 'direct-token', expires_in: 7200 },
      PHONE_OK,
    );

    await expect(service.getPhoneNumber('phoneCode')).resolves.toEqual({
      phoneNumber: '+8613',
      purePhoneNumber: '138',
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    // 只有首次读缓存 1 次（若误进 10 次轮询会变成 11 次）
    expect(redisService.get).toHaveBeenCalledTimes(1);
  });

  it('code2session 遇到微信 -1 瞬时繁忙时退避重试一次并成功', async () => {
    const fetchMock = mockFetch(
      { errcode: -1, errmsg: 'system busy' },
      { openid: 'openid-1', session_key: 'sk-1', unionid: 'u-1' },
    );

    await expect(service.code2session('login-code')).resolves.toEqual({
      openid: 'openid-1',
      sessionKey: 'sk-1',
      unionid: 'u-1',
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('code2session 非重试业务错误（40226）不重试且不向客户端透传微信原始 errmsg', async () => {
    const secretDetail = 'internal risk detail should not leak';
    const fetchMock = mockFetch({
      errcode: 40226,
      errmsg: secretDetail,
    });

    let caught: unknown;
    try {
      await service.code2session('risk-code');
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(InternalServerErrorException);
    expect(String((caught as Error).message)).not.toContain(secretDetail);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
