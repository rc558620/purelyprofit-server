import {
  Injectable,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { RedisService } from '../../redis/redis.service';
import { RedisLockService } from '../../redis/redis-lock.service';
import { runClubLockedLoad } from '../shared/club-cache-load-lock.helper';
import {
  getRequiredWechatConfig,
  isRetryableWechatErrcode,
  sleepMs,
  WechatNetworkException,
  WECHAT_API_MAX_ATTEMPTS,
  WECHAT_API_TIMEOUT_MS,
  WECHAT_RETRY_DELAY_MS,
  WECHAT_USER_AGENT,
} from './club-wechat-api.utils';

interface WechatAccessTokenRawResponse {
  access_token?: string;
  errcode?: number;
  errmsg?: string;
  expires_in?: number;
}

/**
 * 微信小程序服务端 access_token 缓存与刷新。
 *
 * - Redis 读 / 写 / 锁异常只降级不阻断：只要微信 `cgi-bin/token` 返回了 token，
 *   即使写缓存失败也把本次 token 返回给调用方；
 * - 40001 / 40014 时由 `invalidateAccessTokenIfCurrent` 删除失效缓存，配合重试恢复；
 * - 跨 worker 单飞：锁被他人占用才轮询缓存，锁异常直接回源不空等。
 */
@Injectable()
export class ClubWechatAccessTokenService {
  private readonly logger = new Logger(ClubWechatAccessTokenService.name);

  private static readonly CACHE_KEY_PREFIX = 'club:wechat:access_token:';
  /** access_token 有效期 7200s，提前 5 分钟过期 */
  private static readonly CACHE_TTL_SECONDS = 6900;
  private static readonly LOCK_PREFIX = 'club-wechat-access-token:refresh:';
  private static readonly WAIT_ATTEMPTS = 10;
  private static readonly WAIT_INTERVAL_MS = 150;

  constructor(
    private readonly configService: ConfigService,
    private readonly redisService: RedisService,
    private readonly redisLockService: RedisLockService,
  ) {}

  async getAccessToken(): Promise<string> {
    const appId = getRequiredWechatConfig(this.configService, 'wechat.appId');
    const cacheKey = `${ClubWechatAccessTokenService.CACHE_KEY_PREFIX}${appId}`;

    const cached = await this.readAccessTokenCache(cacheKey);
    if (cached) return cached;

    return runClubLockedLoad(
      this.redisLockService,
      {
        lockResource: `${ClubWechatAccessTokenService.LOCK_PREFIX}${appId}`,
        readCached: () => this.readAccessTokenCache(cacheKey),
        loadAndPublish: () => this.refreshAccessToken(appId, cacheKey),
        waitAttempts: ClubWechatAccessTokenService.WAIT_ATTEMPTS,
        waitIntervalMs: ClubWechatAccessTokenService.WAIT_INTERVAL_MS,
      },
      this.logger,
    );
  }

  /**
   * 仅当缓存里仍是这个已失效 token 时才删除，避免误删其它 worker 刚刷新的新 token。
   */
  async invalidateAccessTokenIfCurrent(accessToken: string): Promise<void> {
    const appId = getRequiredWechatConfig(this.configService, 'wechat.appId');
    const cacheKey = `${ClubWechatAccessTokenService.CACHE_KEY_PREFIX}${appId}`;

    const cached = await this.readAccessTokenCache(cacheKey);
    if (cached !== accessToken) return;

    try {
      await this.redisService.del(cacheKey);
    } catch (error) {
      this.logger.warn(
        `删除失效微信 access_token 缓存失败: ${this.toMessage(error)}`,
      );
    }
  }

  private async readAccessTokenCache(cacheKey: string): Promise<string | null> {
    try {
      return await this.redisService.get(cacheKey);
    } catch (error) {
      this.logger.warn(
        `读取微信 access_token 缓存失败，回退回源: ${this.toMessage(error)}`,
      );
      return null;
    }
  }

  private async refreshAccessToken(
    appId: string,
    cacheKey: string,
  ): Promise<string> {
    const appSecret = getRequiredWechatConfig(
      this.configService,
      'wechat.appSecret',
    );
    const url = new URL('https://api.weixin.qq.com/cgi-bin/token');
    url.searchParams.set('grant_type', 'client_credential');
    url.searchParams.set('appid', appId);
    url.searchParams.set('secret', appSecret);

    let result: WechatAccessTokenRawResponse | null = null;
    for (let attempt = 1; attempt <= WECHAT_API_MAX_ATTEMPTS; attempt += 1) {
      try {
        result = await this.fetchTokenOnce(url.toString());
      } catch (error) {
        if (!(error instanceof WechatNetworkException)) throw error;
        if (attempt === WECHAT_API_MAX_ATTEMPTS) break;
        await sleepMs(WECHAT_RETRY_DELAY_MS);
        continue;
      }

      if (!isRetryableWechatErrcode(result.errcode)) break;
      if (attempt < WECHAT_API_MAX_ATTEMPTS) {
        await sleepMs(WECHAT_RETRY_DELAY_MS);
      }
    }

    if (!result?.access_token) {
      this.logger.error(
        `微信 getAccessToken 返回异常，errcode=${result?.errcode ?? 'network'}`,
      );
      throw new InternalServerErrorException('微信服务暂时不可用，请稍后重试');
    }

    await this.writeAccessTokenCache(cacheKey, result.access_token);
    return result.access_token;
  }

  private async fetchTokenOnce(
    url: string,
  ): Promise<WechatAccessTokenRawResponse> {
    try {
      const response = await fetch(url, {
        headers: { 'User-Agent': WECHAT_USER_AGENT },
        signal: AbortSignal.timeout(WECHAT_API_TIMEOUT_MS),
      });
      return (await response.json()) as WechatAccessTokenRawResponse;
    } catch (error) {
      if (error instanceof WechatNetworkException) throw error;
      throw new WechatNetworkException(error);
    }
  }

  private async writeAccessTokenCache(
    cacheKey: string,
    accessToken: string,
  ): Promise<void> {
    try {
      await this.redisService.set(
        cacheKey,
        accessToken,
        ClubWechatAccessTokenService.CACHE_TTL_SECONDS,
      );
    } catch (error) {
      this.logger.warn(
        `写入微信 access_token 缓存失败，直接使用本次新 token: ${this.toMessage(error)}`,
      );
    }
  }

  private toMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}
