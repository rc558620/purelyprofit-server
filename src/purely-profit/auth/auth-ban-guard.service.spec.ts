import { AuthBanGuardService } from './auth-ban-guard.service';
import { buildPulseAdminMemberBanReasonKey } from './auth.utils';

const USER_ID = 501;
const STORE_ID = 18;

/** 封禁判定用的最小 Redis 替身：只认 `...:{storeId}:ban-reason` 这类 key */
class FakeBanRedis {
  readonly banReasons = new Map<number, string>();
  readonly deletedKeys: string[] = [];

  getJson<T>(key: string): Promise<T | null> {
    return Promise.resolve((this.readBanReason(key) ?? null) as T | null);
  }

  mgetJson<T>(keys: string[]): Promise<(T | null)[]> {
    return Promise.resolve(
      keys.map((key) => (this.readBanReason(key) ?? null) as T | null),
    );
  }

  del(key: string): Promise<number> {
    this.deletedKeys.push(key);
    this.banReasons.delete(this.parseStoreId(key));
    return Promise.resolve(1);
  }

  setJson(): Promise<void> {
    return Promise.resolve();
  }

  private readBanReason(key: string): string | undefined {
    return this.banReasons.get(this.parseStoreId(key));
  }

  private parseStoreId(key: string): number {
    const matched = /:(\d+):ban-reason$/.exec(key);
    return matched === null ? 0 : Number(matched[1]);
  }
}

describe('AuthBanGuardService', () => {
  let prisma: {
    store: { findMany: jest.Mock };
    pulseMemberState: { findMany: jest.Mock };
  };
  let redis: FakeBanRedis;
  let service: AuthBanGuardService;

  beforeEach(() => {
    prisma = {
      store: { findMany: jest.fn().mockResolvedValue([{ id: STORE_ID }]) },
      pulseMemberState: { findMany: jest.fn().mockResolvedValue([]) },
    };
    redis = new FakeBanRedis();
    service = new AuthBanGuardService(prisma as never, redis as never);
  });

  describe('登录闸门 ensureUserNotBanned（以库为事实源）', () => {
    it('缓存缺失但库里已封禁时拒绝登录', async () => {
      // 回归用例：封禁只写库、Redis 无缓存时，旧实现会读不到原因而放行
      prisma.pulseMemberState.findMany.mockResolvedValue([
        { storeId: STORE_ID, banReason: '其他' },
      ]);

      await expect(service.ensureUserNotBanned(USER_ID)).rejects.toThrow(
        '账号已被封禁',
      );
    });

    it('库里没有封禁记录时放行', async () => {
      await expect(
        service.ensureUserNotBanned(USER_ID),
      ).resolves.toBeUndefined();
    });

    it('仅部分关联门店被封禁时放行', async () => {
      prisma.store.findMany.mockResolvedValue([{ id: 18 }, { id: 19 }]);
      prisma.pulseMemberState.findMany.mockResolvedValue([
        { storeId: 18, banReason: '其他' },
      ]);

      await expect(
        service.ensureUserNotBanned(USER_ID),
      ).resolves.toBeUndefined();
    });
  });

  describe('JWT 热路径 ensureUserNotBannedWithRelatedStoreIdsCache', () => {
    it('缓存无封禁记录时直接放行且不查库', async () => {
      await service.ensureUserNotBannedWithRelatedStoreIdsCache(
        USER_ID,
        JSON.stringify([STORE_ID]),
      );

      expect(prisma.pulseMemberState.findMany).not.toHaveBeenCalled();
    });

    it('缓存与库都判定为封禁时拒绝', async () => {
      redis.banReasons.set(STORE_ID, '其他');
      prisma.pulseMemberState.findMany.mockResolvedValue([
        { storeId: STORE_ID, banReason: '其他' },
      ]);

      await expect(
        service.ensureUserNotBannedWithRelatedStoreIdsCache(
          USER_ID,
          JSON.stringify([STORE_ID]),
        ),
      ).rejects.toThrow('账号已被封禁');
    });

    it('缓存残留封禁但库里已解封时放行并清除脏缓存', async () => {
      redis.banReasons.set(STORE_ID, '其他');
      prisma.pulseMemberState.findMany.mockResolvedValue([]);

      await expect(
        service.ensureUserNotBannedWithRelatedStoreIdsCache(
          USER_ID,
          JSON.stringify([STORE_ID]),
        ),
      ).resolves.toBeUndefined();

      expect(redis.deletedKeys).toContain(
        buildPulseAdminMemberBanReasonKey(STORE_ID),
      );
    });
  });
});
