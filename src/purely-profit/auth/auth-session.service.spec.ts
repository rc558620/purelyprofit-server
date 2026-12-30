import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { UnauthorizedException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { AuthBanGuardService } from './auth-ban-guard.service';
import { AuthSessionService } from './auth-session.service';
import { AuthRefreshTokenService } from './auth-refresh-token.service';
import { RedisService } from '../../redis/redis.service';
import { aNonNegativeNumber } from '../../spec-matchers';

describe('AuthSessionService – Refresh Token', () => {
  let service: AuthSessionService;
  const mockRedis = {
    get: jest.fn(),
    set: jest.fn(),
    del: jest.fn(),
    delMany: jest.fn(),
    getJson: jest.fn(),
    getJsonAndDelete: jest.fn(),
    setJson: jest.fn(),
    sadd: jest.fn(),
    smembers: jest.fn(),
    srem: jest.fn(),
    zadd: jest.fn(),
    zcard: jest.fn(),
    zrange: jest.fn(),
    zremrangebyrank: jest.fn(),
    zscore: jest.fn(),
    mget: jest.fn(),
    incr: jest.fn(),
    expire: jest.fn(),
  };
  const mockJwt = {
    signAsync: jest.fn(),
  };
  const mockPrisma = {
    user: { findUnique: jest.fn() },
  };
  const mockBanGuard = {
    ensureUserNotBanned: jest.fn(),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    mockRedis.get.mockResolvedValue(null);
    mockRedis.set.mockResolvedValue(undefined);
    mockRedis.del.mockResolvedValue(undefined);
    mockRedis.delMany.mockResolvedValue(0);
    mockRedis.getJson.mockResolvedValue(null);
    mockRedis.getJsonAndDelete.mockResolvedValue(null);
    mockRedis.setJson.mockResolvedValue(undefined);
    mockRedis.sadd.mockResolvedValue(undefined);
    mockRedis.smembers.mockResolvedValue([]);
    mockRedis.srem.mockResolvedValue(undefined);
    mockRedis.zadd.mockResolvedValue(undefined);
    mockRedis.zcard.mockResolvedValue(0);
    mockRedis.zrange.mockResolvedValue([]);
    mockRedis.zremrangebyrank.mockResolvedValue(0);
    mockRedis.zscore.mockResolvedValue(null);
    mockRedis.mget.mockResolvedValue([]);
    mockRedis.incr.mockResolvedValue(1);
    mockRedis.expire.mockResolvedValue(true);
    mockJwt.signAsync.mockResolvedValue('mock-jwt-token');
    mockPrisma.user.findUnique.mockResolvedValue(null);
    mockBanGuard.ensureUserNotBanned.mockResolvedValue(undefined);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthSessionService,
        {
          provide: RedisService,
          useValue: mockRedis,
        },
        { provide: JwtService, useValue: mockJwt },
        { provide: PrismaService, useValue: mockPrisma },
        { provide: AuthBanGuardService, useValue: mockBanGuard },
        AuthRefreshTokenService,
        {
          provide: ConfigService,
          useValue: {
            get: (key: string) => {
              const config: Record<string, string | number | undefined> = {
                'auth.refreshTokenTtlSeconds': 2592000,
                'jwt.expiresIn': '7d',
              };
              return config[key];
            },
          },
        },
      ],
    }).compile();

    service = module.get(AuthSessionService);
  });

  describe('signToken', () => {
    it('返回 access_token + refresh_token + expires_in + userId', async () => {
      const result = await service.signToken(42, {
        phone: '13800138000',
        email: 'phone_138@purelyprofit.local',
        accountScope: 'purely_profit',
      });

      expect(result.access_token).toBe('mock-jwt-token');
      expect(result.refresh_token).toMatch(/^rt_[a-f0-9]{64}$/);
      expect(result.expires_in).toBe(604800); // 7 days in seconds
      expect(result.userId).toBe(42);
    });

    it('refresh_token 的 hash 存入 Redis', async () => {
      await service.signToken(42, {
        phone: '13800138000',
        email: 'phone_138@purelyprofit.local',
        accountScope: 'purely_profit',
      });

      // setJson 仅被调用 1 次：token payload（索引走 sadd）
      expect(mockRedis.setJson).toHaveBeenCalledTimes(1);

      // 存储 token payload
      const [key, payload, ttl] = mockRedis.setJson.mock.calls[0];
      expect(key).toMatch(/^auth:refresh-token:[a-f0-9]{64}$/);
      expect(payload).toEqual({
        userId: 42,
        phone: '13800138000',
        email: 'phone_138@purelyprofit.local',
        accountScope: 'purely_profit',
        sessionVersion: 0,
      });
      expect(ttl).toBe(2592000); // 30 days
    });

    it('维护 userId 索引（Redis SET，原子写入）', async () => {
      await service.signToken(42, {
        phone: '13800138000',
        email: 'phone_138@purelyprofit.local',
        accountScope: 'purely_profit',
      });

      // 索引通过 SADD 原子写入，避免并发刷新丢失引用
      expect(mockRedis.sadd).toHaveBeenCalledWith(
        'auth:refresh-token:user-index:42',
        expect.stringMatching(/^[a-f0-9]{64}$/),
        2592000,
      );
    });
  });

  describe('refreshAccessToken', () => {
    it('有效 refresh_token 返回新 token pair', async () => {
      // 先签发一个 token
      const original = await service.signToken(42, {
        phone: '13800138000',
        email: 'phone_138@purelyprofit.local',
        accountScope: 'purely_profit',
      });

      // GETDEL 原子消费旧 token payload
      mockRedis.getJsonAndDelete.mockResolvedValue({
        userId: 42,
        phone: '13800138000',
        email: 'phone_138@purelyprofit.local',
        accountScope: 'purely_profit',
      });
      // 模拟 Redis user-index set 查找（generateRefreshToken 内部）
      mockRedis.smembers.mockResolvedValue([]);

      const result = await service.refreshAccessToken(original.refresh_token!);

      expect(result).not.toBeNull();
      expect(result!.access_token).toBe('mock-jwt-token');
      expect(result!.refresh_token).toMatch(/^rt_[a-f0-9]{64}$/);
      // 新 refresh_token 应与旧的不同
      expect(result!.refresh_token).not.toBe(original.refresh_token);
    });

    it('无效 refresh_token 返回 null', async () => {
      mockRedis.getJsonAndDelete.mockResolvedValue(null);

      const result = await service.refreshAccessToken('rt_invalid_token');

      expect(result).toBeNull();
    });

    it('消费后旧 token 被原子消费（GETDEL）', async () => {
      const original = await service.signToken(42, {
        phone: '13800138000',
        email: 'phone_138@purelyprofit.local',
        accountScope: 'purely_profit',
      });

      mockRedis.getJsonAndDelete.mockResolvedValue({
        userId: 42,
        phone: '13800138000',
        email: 'phone_138@purelyprofit.local',
        accountScope: 'purely_profit',
      });
      // user-index set 查找（generateRefreshToken 内部）
      mockRedis.smembers.mockResolvedValue([]);

      await service.refreshAccessToken(original.refresh_token!);

      // GETDEL 应被调用以原子消费旧 token
      expect(mockRedis.getJsonAndDelete).toHaveBeenCalled();
    });
  });

  describe('invalidateAllRefreshTokens', () => {
    it('通过 user-index set 批量删除', async () => {
      const hashes = ['hash1', 'hash2', 'hash3'];
      mockRedis.smembers.mockResolvedValue(hashes);

      await service.invalidateAllRefreshTokens(42);

      // delMany 应被调用删除所有 token key
      expect(mockRedis.delMany).toHaveBeenCalledWith([
        'auth:refresh-token:hash1',
        'auth:refresh-token:hash2',
        'auth:refresh-token:hash3',
      ]);

      // 索引也应被删除
      expect(mockRedis.del).toHaveBeenCalledWith(
        'auth:refresh-token:user-index:42',
      );
    });

    it('无 token 时不报错', async () => {
      mockRedis.smembers.mockResolvedValue([]);

      await expect(
        service.invalidateAllRefreshTokens(999),
      ).resolves.toBeUndefined();
    });
  });

  describe('bumpTokenVersion', () => {
    it('递增 token version', async () => {
      mockRedis.incr.mockResolvedValue(3);
      mockRedis.expire.mockResolvedValue(true);

      await service.bumpTokenVersion(42);

      expect(mockRedis.incr).toHaveBeenCalledWith(
        expect.stringContaining('auth:token-version:42'),
      );
      expect(mockRedis.expire).toHaveBeenCalledWith(
        expect.stringContaining('auth:token-version:42'),
        aNonNegativeNumber,
      );
    });
  });

  describe('registerSession', () => {
    it('owner 账号无会话数限制，直接添加', async () => {
      mockRedis.zcard.mockResolvedValue(10);

      const sid = await service.registerSession(1, 'owner');

      expect(sid).toMatch(/^[a-f0-9]{32}$/);
      expect(mockRedis.zremrangebyrank).not.toHaveBeenCalled();
      expect(mockRedis.zadd).toHaveBeenCalledWith(
        'auth:sessions:1',
        expect.any(Number),
        sid,
        expect.any(Number),
      );
    });

    it('profit_main 账号未达上限时直接添加', async () => {
      mockRedis.zcard.mockResolvedValue(2);

      const sid = await service.registerSession(2, 'profit_main');

      expect(sid).toMatch(/^[a-f0-9]{32}$/);
      expect(mockRedis.zremrangebyrank).not.toHaveBeenCalled();
      expect(mockRedis.zadd).toHaveBeenCalled();
    });

    it('profit_main 账号达到 3 个上限时 FIFO 淘汰最老会话', async () => {
      mockRedis.zcard.mockResolvedValue(3);
      mockRedis.zrange.mockResolvedValue(['oldest-sid']);
      mockRedis.mget.mockResolvedValue(['hash-of-oldest']);

      const sid = await service.registerSession(3, 'profit_main');

      // 淘汰最老的 1 个会话并清理其 refresh token
      expect(mockRedis.zrange).toHaveBeenCalledWith('auth:sessions:3', 0, 0);
      expect(mockRedis.delMany).toHaveBeenCalled();
      expect(mockRedis.zremrangebyrank).toHaveBeenCalledWith(
        'auth:sessions:3',
        0,
        0,
      );
      // 被淘汰会话的 hash 从 user-index set 中原子移除
      expect(mockRedis.srem).toHaveBeenCalledWith(
        'auth:refresh-token:user-index:3',
        'hash-of-oldest',
      );
      expect(mockRedis.zadd).toHaveBeenCalled();
      expect(sid).toMatch(/^[a-f0-9]{32}$/);
    });

    it('profit_sub 账号只允许 1 个会话，踢掉旧的', async () => {
      mockRedis.zcard.mockResolvedValue(1);
      mockRedis.zrange.mockResolvedValue(['old-sid']);
      mockRedis.mget.mockResolvedValue(['old-hash']);

      const sid = await service.registerSession(4, 'profit_sub');

      expect(mockRedis.zremrangebyrank).toHaveBeenCalledWith(
        'auth:sessions:4',
        0,
        0,
      );
      expect(mockRedis.zadd).toHaveBeenCalled();
      expect(sid).toMatch(/^[a-f0-9]{32}$/);
    });

    it('profit_club 账号只允许 1 个会话，踢掉旧的', async () => {
      mockRedis.zcard.mockResolvedValue(1);
      mockRedis.zrange.mockResolvedValue(['old-sid']);
      mockRedis.mget.mockResolvedValue(['old-hash']);

      const sid = await service.registerSession(5, 'profit_club');

      expect(mockRedis.zremrangebyrank).toHaveBeenCalledWith(
        'auth:sessions:5',
        0,
        0,
      );
      expect(mockRedis.zadd).toHaveBeenCalled();
      expect(sid).toMatch(/^[a-f0-9]{32}$/);
    });
  });

  describe('isSessionActive', () => {
    it('会话在 sorted set 中时返回 true', async () => {
      mockRedis.zscore.mockResolvedValue('1720000000000');

      const active = await service.isSessionActive(1, 'abc123');

      expect(active).toBe(true);
      expect(mockRedis.zscore).toHaveBeenCalledWith(
        'auth:sessions:1',
        'abc123',
      );
    });

    it('会话不在 sorted set 中时返回 false', async () => {
      mockRedis.zscore.mockResolvedValue(null);

      const active = await service.isSessionActive(1, 'evicted-sid');

      expect(active).toBe(false);
    });
  });

  describe('removeAllSessions', () => {
    it('清除所有 refresh token 并删除会话列表', async () => {
      mockRedis.smembers.mockResolvedValue(['hash1', 'hash2']);

      await service.removeAllSessions(42);

      // 应删除所有 refresh token
      expect(mockRedis.delMany).toHaveBeenCalledWith([
        'auth:refresh-token:hash1',
        'auth:refresh-token:hash2',
      ]);
      // 应删除 user-index
      expect(mockRedis.del).toHaveBeenCalledWith(
        'auth:refresh-token:user-index:42',
      );
      // 应删除会话列表
      expect(mockRedis.del).toHaveBeenCalledWith('auth:sessions:42');
    });
  });

  describe('refreshAccessToken 会话校验', () => {
    it('已被踢下线的会话无法刷新 token', async () => {
      mockRedis.getJsonAndDelete.mockResolvedValue({
        userId: 42,
        phone: '13800138000',
        email: 'phone_138@purelyprofit.local',
        accountScope: 'purely_profit',
        sid: 'evicted-session-id',
      });
      // 会话已被踢出
      mockRedis.zscore.mockResolvedValue(null);

      const result = await service.refreshAccessToken('rt_' + 'a'.repeat(64));

      expect(result).toBeNull();
    });

    it('活跃会话可以正常刷新 token', async () => {
      mockRedis.getJsonAndDelete.mockResolvedValue({
        userId: 42,
        phone: '13800138000',
        email: 'phone_138@purelyprofit.local',
        accountScope: 'purely_profit',
        sid: 'active-session-id',
      });
      // user-index set 查找（generateRefreshToken 内部）
      mockRedis.smembers.mockResolvedValue([]);
      // 会话仍然活跃
      mockRedis.zscore.mockResolvedValue('1720000000000');

      const result = await service.refreshAccessToken('rt_' + 'a'.repeat(64));

      expect(result).not.toBeNull();
      expect(result!.access_token).toBe('mock-jwt-token');
    });
  });

  describe('refreshAccessToken 版本、封禁与 club phone 一致性回归', () => {
    it('refresh token 的 sessionVersion 落后于当前版本时拒绝续签，不洗白旧 token', async () => {
      mockRedis.getJsonAndDelete.mockResolvedValue({
        userId: 42,
        phone: '13800138000',
        email: 'e',
        accountScope: 'purely_club',
        sessionVersion: 1,
      });
      mockRedis.get.mockResolvedValue('5'); // 当前版本已 bump 到 5

      await expect(service.refreshAccessToken('rt_stale')).resolves.toBeNull();
      expect(mockJwt.signAsync).not.toHaveBeenCalled();
    });

    it('club 账号续期时使用 DB 最新 wechatPhone 而非 refresh token 里冻结的旧占位 phone', async () => {
      mockRedis.getJsonAndDelete.mockResolvedValue({
        userId: 42,
        phone: 'club_wechat:o1',
        email: 'club_wechat_o1@purelyprofit.local',
        accountScope: 'purely_club',
        sessionVersion: 0,
      });
      mockRedis.get.mockResolvedValue(null); // tokenVersion 0
      mockPrisma.user.findUnique.mockResolvedValue({
        email: 'club_wechat_o1@purelyprofit.local',
        wechatPhone: '13800138000',
        wechatOpenid: 'o1',
      });

      const result = await service.refreshAccessToken('rt_old');

      expect(result).not.toBeNull();
      expect(mockJwt.signAsync).toHaveBeenCalledWith(
        expect.objectContaining({
          phone: '13800138000',
          sessionVersion: 0,
        }),
      );
      // 新签发的 refresh token 载荷同步带上了最新真实手机号与 sessionVersion
      const setJsonCalls = mockRedis.setJson.mock.calls;
      const newPayload = setJsonCalls[setJsonCalls.length - 1]?.[1];
      expect(newPayload).toEqual(
        expect.objectContaining({
          phone: '13800138000',
          sessionVersion: 0,
        }),
      );
    });

    it('club 账号合并且 openid/wechatPhone 已迁走的空壳源账号不允许续期', async () => {
      mockRedis.getJsonAndDelete.mockResolvedValue({
        userId: 42,
        phone: 'club_wechat:o1',
        email: 'old',
        accountScope: 'purely_club',
      });
      mockPrisma.user.findUnique.mockResolvedValue({
        email: 'old',
        wechatPhone: null,
        wechatOpenid: null,
      });

      await expect(service.refreshAccessToken('rt_old')).resolves.toBeNull();
      expect(mockJwt.signAsync).not.toHaveBeenCalled();
    });

    it('续期前检查封禁：已封禁用户拒绝签发新 token', async () => {
      mockRedis.getJsonAndDelete.mockResolvedValue({
        userId: 42,
        phone: '13800138000',
        email: 'e',
        accountScope: 'purely_profit',
      });
      mockBanGuard.ensureUserNotBanned.mockRejectedValue(
        new UnauthorizedException('账号已被封禁'),
      );

      await expect(
        service.refreshAccessToken('rt_banned'),
      ).rejects.toBeInstanceOf(UnauthorizedException);
      expect(mockJwt.signAsync).not.toHaveBeenCalled();
    });

    it('消费 refresh token 后从 user-index 摘除已消费哈希，避免索引膨胀', async () => {
      mockRedis.getJsonAndDelete.mockResolvedValue({
        userId: 42,
        phone: '13800138000',
        email: 'e',
        accountScope: 'purely_profit',
      });

      await service.refreshAccessToken('rt_once');

      expect(mockRedis.srem).toHaveBeenCalledWith(
        'auth:refresh-token:user-index:42',
        expect.stringMatching(/^[a-f0-9]{64}$/),
      );
    });
  });

  describe('签发 token 时 token version TTL 滑动续期', () => {
    it('签发时 key 存在则刷新 30 天 TTL，避免自然过期后版本号归零', async () => {
      mockRedis.get.mockResolvedValue('3');

      await service.signToken(42, {
        phone: '13800138000',
        email: 'e',
        accountScope: 'purely_club',
      });

      expect(mockRedis.expire).toHaveBeenCalledWith(
        expect.stringContaining('auth:token-version:42'),
        30 * 24 * 60 * 60,
      );
    });

    it('key 不存在时签发不发 expire 命令，getTokenVersion 纯读不写', async () => {
      mockRedis.get.mockResolvedValue(null);

      await service.signToken(42, {
        phone: '13800138000',
        email: 'e',
        accountScope: 'purely_club',
      });
      mockRedis.get.mockResolvedValue('2');
      await expect(service.getTokenVersion(42)).resolves.toBe(2);

      expect(mockRedis.expire).not.toHaveBeenCalled();
    });
  });
});
