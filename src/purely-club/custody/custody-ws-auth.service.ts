// 客存 WebSocket 统一会话鉴权：与 HTTP JwtStrategy / ClubJwtAuthGuard 对齐
// （用户存在 + 封禁 + tokenVersion + sessionActive + accountScope/audience + 可选 membership）。
import {
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { AuthBanGuardService } from '../../purely-profit/auth/auth-ban-guard.service';
import { AuthMembershipResolverService } from '../../purely-profit/auth/auth-membership-resolver.service';
import { AuthSessionService } from '../../purely-profit/auth/auth-session.service';
import { AuthUserCacheService } from '../../purely-profit/auth/auth-user-cache.service';
import { resolveAuthIdentity } from '../../purely-profit/auth/auth.utils';
import type { AuthenticatedMembership } from '../../purely-profit/access-control/access-control.service';
import type {
  AuthenticatedUser,
  JwtPayload,
} from '../../purely-profit/auth/strategies/jwt.strategy';
import type {
  AuthenticatedAccountScope,
  TokenAudience,
} from '../../shared/auth/auth-account.types';

export interface CustodyWsAuthOptions {
  allowedScopes: readonly AuthenticatedAccountScope[];
  allowedAudiences: readonly TokenAudience[];
  /** B 端 Socket.IO 订阅门店房间需要 currentMembership 做权限判定 */
  withMembership?: boolean;
}

export interface CustodyWsVerifiedIdentity {
  userId: number;
  email: string;
  phone: string;
  name: string | null;
  accountScope: AuthenticatedAccountScope;
  currentMembership: AuthenticatedMembership | null;
  payload: JwtPayload;
}

@Injectable()
export class CustodyWsAuthService {
  private readonly pulseDevAccountEmails: Set<string>;
  private readonly adminLoginPhone: string;

  constructor(
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly authUserCacheService: AuthUserCacheService,
    private readonly authSessionService: AuthSessionService,
    private readonly authBanGuardService: AuthBanGuardService,
    private readonly authMembershipResolverService: AuthMembershipResolverService,
  ) {
    this.pulseDevAccountEmails = new Set(
      (this.configService.get<string[]>('pulse.devAccountEmails') ?? []).map(
        (email) => email.trim().toLowerCase(),
      ),
    );
    this.adminLoginPhone =
      this.configService.get<string>('auth.adminLoginPhone') ?? '13619654020';
  }

  /**
   * 校验客存 WS token 与当前会话活性。抛 UnauthorizedException / ForbiddenException。
   *
   * 不仅在握手调用：原生 WS 每 60s 周期复核、每次订阅复核以及 Socket.IO 订阅前复核
   * 都走同一方法，确保换绑手机号、被顶下线、登出、封禁后已建立的 WS 不会永久挂在旧身份上。
   */
  async verifyToken(
    token: string,
    options: CustodyWsAuthOptions,
  ): Promise<CustodyWsVerifiedIdentity> {
    let payload: JwtPayload;
    try {
      payload = this.jwtService.verify<JwtPayload>(token);
    } catch {
      throw new UnauthorizedException('认证失败，请重新登录');
    }
    if (!payload || !Number.isInteger(payload.sub) || payload.sub <= 0) {
      throw new UnauthorizedException('认证失败，请重新登录');
    }

    const user = await this.authUserCacheService.resolveUser(payload.sub);
    if (!user) {
      throw new UnauthorizedException('用户不存在');
    }

    await this.authBanGuardService.ensureUserNotBanned(user.id);
    const tokenVersion = await this.authSessionService.getTokenVersion(user.id);
    if ((payload.sessionVersion ?? 0) < tokenVersion) {
      throw new UnauthorizedException('登录态已失效，请重新登录');
    }
    if (payload.sid) {
      const active = await this.authSessionService.isSessionActive(
        user.id,
        payload.sid,
      );
      if (!active) {
        throw new UnauthorizedException(
          '您的账号已在其他设备登录，当前会话已失效',
        );
      }
    }

    const identity = resolveAuthIdentity(
      user.email,
      payload.phone,
      this.pulseDevAccountEmails,
      this.adminLoginPhone,
    );
    const accountScope = payload.accountScope ?? identity.accountScope;
    if (!options.allowedScopes.includes(accountScope)) {
      throw new ForbiddenException('当前账号产品线不可订阅该客存房间');
    }
    if (
      payload.aud != null &&
      !options.allowedAudiences.includes(payload.aud)
    ) {
      throw new ForbiddenException('token 产品线不匹配，无法订阅客存');
    }

    const currentMembership = options.withMembership
      ? await this.authMembershipResolverService.resolveAuthenticatedMembership(
          payload,
          user.email,
        )
      : null;

    return {
      userId: user.id,
      email: user.email,
      phone: payload.phone,
      name: user.name,
      accountScope,
      currentMembership,
      payload,
    };
  }

  /** 将已校验身份转为 B 端权限服务可消费的 AuthenticatedUser */
  toAuthenticatedUser(identity: CustodyWsVerifiedIdentity): AuthenticatedUser {
    return {
      id: identity.userId,
      email: identity.email,
      phone: identity.phone,
      name: identity.name,
      createdAt: new Date(0),
      updatedAt: new Date(0),
      lastActiveAt: null,
      accountScope: identity.accountScope,
      currentMembership: identity.currentMembership,
      tokenAudience: identity.payload.aud,
    };
  }
}
