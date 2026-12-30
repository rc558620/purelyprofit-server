import { Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { randomBytes } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { RedisService } from '../../redis/redis.service';
import { PrismaService } from '../../prisma/prisma.service';
import { AuthTokenResponseDto } from './dto/auth-token-response.dto';
import type { JwtPayload } from './strategies/jwt.strategy';
import type { AccountIdentifiers, SessionCategory } from './auth-account.types';
import {
  buildClubWechatMemberPhone,
  buildTokenVersionKey,
  determineTokenAudience,
} from './auth.utils';
import { AuthBanGuardService } from './auth-ban-guard.service';
import {
  AUTH_SESSION_SET_KEY_PREFIX,
  AUTH_SESSION_SET_TTL_SECONDS,
  MAX_SESSIONS_CLUB,
  MAX_SESSIONS_PROFIT_MAIN,
  MAX_SESSIONS_PROFIT_SUB,
} from './auth.constants';
import { AuthRefreshTokenService } from './auth-refresh-token.service';

/**
 * Token version key 的 TTL（秒）。
 * 设置为 30 天，大于 JWT 最大有效期（默认 7 天），确保在 JWT 有效期内 version 始终可查。
 * 用户长期不活跃后 version 自然过期归零，避免 Redis 内存泄漏。
 */
const TOKEN_VERSION_TTL_SECONDS = 30 * 24 * 60 * 60;

/**
 * 会话与令牌生命周期编排。
 *
 * 职责边界：
 * - 本类负责 access_token 签发、活跃会话（sorted set）与 token version；
 * - refresh token 的持久化 / 轮换 / 吊销由 `AuthRefreshTokenService` 承担。
 */
@Injectable()
export class AuthSessionService {
  private readonly accessTokenTtlSeconds: number;

  constructor(
    private readonly redisService: RedisService,
    private readonly jwtService: JwtService,
    private readonly authRefreshTokenService: AuthRefreshTokenService,
    configService: ConfigService,
    private readonly prisma: PrismaService,
    private readonly authBanGuardService: AuthBanGuardService,
  ) {
    // 解析 JWT expiresIn 为秒数，用于返回 expires_in 字段
    this.accessTokenTtlSeconds = this.parseExpiresInToSeconds(
      configService.get<string>('jwt.expiresIn') ?? '7d',
    );
  }

  async signToken(
    userId: number,
    identifiers: AccountIdentifiers,
    sid?: string,
  ): Promise<AuthTokenResponseDto> {
    const sessionVersion = await this.getTokenVersionForIssue(userId);
    const payload: JwtPayload = {
      sub: userId,
      phone: identifiers.phone,
      accountScope: identifiers.accountScope,
      sessionVersion,
      aud: determineTokenAudience(identifiers.accountScope),
      ...(identifiers.staffId != null ? { staffId: identifiers.staffId } : {}),
      ...(sid != null ? { sid } : {}),
    };

    const refreshToken = await this.authRefreshTokenService.issue({
      userId,
      phone: identifiers.phone,
      email: identifiers.email,
      accountScope: identifiers.accountScope,
      sessionVersion,
      ...(identifiers.staffId != null ? { staffId: identifiers.staffId } : {}),
      ...(sid != null ? { sid } : {}),
    });

    return {
      access_token: await this.jwtService.signAsync(payload),
      refresh_token: refreshToken,
      expires_in: this.accessTokenTtlSeconds,
      userId,
    };
  }

  /**
   * 使用 refresh token 签发新的 access_token + refresh_token（轮换）
   *
   * - 旧 refresh token 立即失效（一次性使用）
   * - 返回新的 access_token + refresh_token
   *
   * @returns 新的 token 响应，若 refresh token 无效则返回 null
   */
  async refreshAccessToken(
    rawRefreshToken: string,
  ): Promise<AuthTokenResponseDto | null> {
    // 原子 GET+DEL，消除并发 refresh 派生多个有效 token 的竞态条件
    const stored = await this.authRefreshTokenService.consume(rawRefreshToken);
    if (!stored) return null;

    // token version 已被 bump 时，签发时的旧 refresh token 不允许洗出新 token
    if (stored.sessionVersion !== undefined) {
      const currentVersion = await this.getTokenVersion(stored.userId);
      if (stored.sessionVersion < currentVersion) return null;
    }

    // 检查会话是否仍活跃（已被踢下线的会话不允许刷新）
    if (
      stored.sid &&
      !(await this.isSessionActive(stored.userId, stored.sid))
    ) {
      return null;
    }

    await this.authBanGuardService.ensureUserNotBanned(stored.userId);

    const identifiers = await this.resolveRefreshIdentifiers(stored);
    if (!identifiers) return null;

    // 签发新的 token pair（保留同一会话的 sid）
    return this.signToken(stored.userId, identifiers, stored.sid);
  }

  /**
   * 续期标识解析：club 账号的 phone 以 DB 最新 wechatPhone / openid 为准，
   * 不用签发 refresh token 时冻结的旧 phone（避免绑定/换号后旧 phone 复活）。
   */
  private async resolveRefreshIdentifiers(stored: {
    userId: number;
    phone: string;
    email: string;
    accountScope?: string;
    staffId?: number;
  }): Promise<AccountIdentifiers | null> {
    const accountScope =
      stored.accountScope as AccountIdentifiers['accountScope'];
    if (accountScope !== 'purely_club') {
      return {
        phone: stored.phone,
        email: stored.email,
        accountScope,
        ...(stored.staffId != null ? { staffId: stored.staffId } : {}),
      };
    }

    const user = await this.prisma.user.findUnique({
      where: { id: stored.userId },
      select: { email: true, wechatPhone: true, wechatOpenid: true },
    });
    if (!user) return null;

    // 合并后被迁走 openid 与 wechatPhone 的空壳源账号：禁止再续发 token
    const wechatPhone = user.wechatPhone?.trim() ?? '';
    if (!wechatPhone && !user.wechatOpenid) return null;

    const phone =
      wechatPhone || buildClubWechatMemberPhone(user.wechatOpenid ?? '');
    return {
      phone,
      email: user.email || stored.email,
      accountScope,
    };
  }

  /**
   * 使指定用户的所有 refresh token 失效（密码变更/强制登出时调用）
   *
   * 具体清理策略见 `AuthRefreshTokenService.invalidateAll`。
   */
  async invalidateAllRefreshTokens(userId: number): Promise<void> {
    await this.authRefreshTokenService.invalidateAll(userId);
  }

  // ── 会话生命周期管理 ─────────────────────────────────────

  /**
   * 活跃会话 sorted set 的 key。
   *
   * 静态导出是为了让「批量读取」链路（AuthValidateContextService）能把会话活性检查
   * 合进同一次 pipeline 往返，同时不复制 key 格式——key 只在这里定义一处。
   */
  static buildSessionSetKey(userId: number): string {
    return `${AUTH_SESSION_SET_KEY_PREFIX}${userId}`;
  }

  private buildSessionKey(userId: number): string {
    return AuthSessionService.buildSessionSetKey(userId);
  }

  /**
   * 注册新会话并按账号类型执行并发会话淘汰：
   * - owner：无限制
   * - profit_main：最多 3 个，FIFO 淘汰最老的
   * - profit_sub / profit_club：只允许 1 个，踢掉所有旧的
   *
   * @returns 新会话的 sid
   */
  async registerSession(
    userId: number,
    category: SessionCategory,
  ): Promise<string> {
    const sid = randomBytes(16).toString('hex');
    const key = this.buildSessionKey(userId);
    const now = Date.now();

    const maxSessions = this.getMaxSessions(category);

    if (maxSessions !== Infinity) {
      const currentCount = await this.redisService.zcard(key);
      if (currentCount >= maxSessions) {
        const removeCount = currentCount - maxSessions + 1;
        // FIFO 淘汰最老的会话：先精确清理被淘汰会话的 refresh token
        await this.cleanupEvictedSessions(userId, key, removeCount);
      }
    }

    await this.redisService.zadd(key, now, sid, AUTH_SESSION_SET_TTL_SECONDS);
    return sid;
  }

  /**
   * 检查指定会话是否仍在活跃列表中
   */
  async isSessionActive(userId: number, sid: string): Promise<boolean> {
    const key = this.buildSessionKey(userId);
    const score = await this.redisService.zscore(key, sid);
    return score !== null;
  }

  /**
   * 移除用户的所有活跃会话（密码变更/重置时调用）
   */
  async removeAllSessions(userId: number): Promise<void> {
    await this.invalidateAllRefreshTokens(userId);
    await this.redisService.del(this.buildSessionKey(userId));
  }

  /**
   * 清理被淘汰会话的 refresh token 与 sid 映射，并从 sorted set 中移除。
   *
   * 先按 sid 精确吊销 refresh token（避免旧会话在淘汰后仍能刷新），
   * 再按 rank 从 sorted set 中剔除。
   */
  private async cleanupEvictedSessions(
    userId: number,
    sessionKey: string,
    removeCount: number,
  ): Promise<void> {
    if (removeCount <= 0) return;

    // sorted set 中 score 最小的 removeCount 个会话即被淘汰对象
    const evictedSids = await this.redisService.zrange(
      sessionKey,
      0,
      removeCount - 1,
    );
    if (evictedSids.length === 0) return;

    await this.authRefreshTokenService.revokeSessions(userId, evictedSids);
    await this.redisService.zremrangebyrank(sessionKey, 0, removeCount - 1);
  }

  private getMaxSessions(category: SessionCategory): number {
    switch (category) {
      case 'owner':
        return Infinity;
      case 'profit_main':
        return MAX_SESSIONS_PROFIT_MAIN;
      case 'profit_sub':
        return MAX_SESSIONS_PROFIT_SUB;
      case 'profit_club':
        return MAX_SESSIONS_CLUB;
      default:
        return MAX_SESSIONS_PROFIT_SUB;
    }
  }

  /**
   * 原子递增 token version，使旧 access_token 立即失效。
   *
   * 使用 Redis INCR 替代 GET + SET，避免并发场景下版本号丢失。
   * INCR 后刷新 TTL，确保在 JWT 有效期内 version 始终可查。
   */
  async bumpTokenVersion(userId: number): Promise<void> {
    const key = buildTokenVersionKey(userId);
    await this.redisService.incr(key);
    await this.redisService.expire(key, TOKEN_VERSION_TTL_SECONDS);
  }

  async getTokenVersion(userId: number): Promise<number> {
    const rawVersion = await this.redisService.get(
      buildTokenVersionKey(userId),
    );
    return AuthSessionService.parseTokenVersion(rawVersion);
  }

  /**
   * 签发 token 时读取版本并滑动续期 TTL：避免活跃用户的 version key 在 30 天未 bump
   * 后自然过期归零，导致后续 INCR 回到 1 而放过旧 version=1 的 access_token。
   * 只放在签发链路，鉴权降级读路径保持纯只读、不额外发写命令。
   */
  private async getTokenVersionForIssue(userId: number): Promise<number> {
    const key = buildTokenVersionKey(userId);
    const rawVersion = await this.redisService.get(key);
    if (rawVersion !== null) {
      await this.redisService.expire(key, TOKEN_VERSION_TTL_SECONDS);
    }
    return AuthSessionService.parseTokenVersion(rawVersion);
  }

  /**
   * 解析 token 版本原始值：key 不存在按 0 处理，非法值同样归零（沿用历史口径）。
   *
   * 批量读取链路拿到的是原始字符串，解析口径必须与本 service 唯一对齐，
   * 否则两条链路的「版本失效」判定会出现分叉。
   */
  static parseTokenVersion(rawVersion: string | null): number {
    const parsedVersion = Number.parseInt(rawVersion ?? '0', 10);
    return Number.isNaN(parsedVersion) ? 0 : parsedVersion;
  }

  private parseExpiresInToSeconds(expiresIn: string): number {
    const match = expiresIn.match(/^(\d+)([smhdwy]?)$/);
    if (!match) return 7 * 24 * 3600; // fallback 7 days

    const value = parseInt(match[1], 10);
    const unit = match[2] || 's';

    switch (unit) {
      case 's':
        return value;
      case 'm':
        return value * 60;
      case 'h':
        return value * 3600;
      case 'd':
        return value * 86400;
      case 'w':
        return value * 604800;
      case 'y':
        return value * 31536000;
      default:
        return value;
    }
  }
}
