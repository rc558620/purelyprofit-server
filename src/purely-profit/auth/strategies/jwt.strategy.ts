import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { AuthLastActiveService } from '../auth-last-active.service';
import { AUTH_LAST_ACTIVE_THROTTLE_MS } from '../auth.constants';
import { AuthMembershipResolverService } from '../auth-membership-resolver.service';
import { AuthValidateContextService } from '../auth-validate-context.service';
import type {
  AuthenticatedAccountScope,
  AuthPulseMode,
  TokenAudience,
} from '../auth-account.types';
import { resolveAuthIdentity } from '../auth.utils';

export interface AuthenticatedUser {
  id: number;
  email: string;
  phone: string;
  name: string | null;
  createdAt: Date;
  updatedAt: Date;
  lastActiveAt: Date | null;
  accountScope?: AuthenticatedAccountScope;
  currentMembership:
    | import('../../access-control/access-control.service').AuthenticatedMembership
    | null;
  pulseMode?: AuthPulseMode;
  isPulseDeveloper?: boolean;
  /** token 的 aud 字段，用于 Guard 层产品线 audience 校验 */
  tokenAudience?: TokenAudience;
}

export interface JwtPayload {
  sub: number;
  phone: string;
  accountScope?: AuthenticatedAccountScope;
  sessionVersion?: number;
  /** 登录时命中的 Staff ID，用于 membership 精确解析（旧 token 可能无此字段） */
  staffId?: number;
  /** 会话唯一标识，用于精细化会话管理（旧 token 可能无此字段） */
  sid?: string;
  /**
   * token audience，标识签发时的产品线上下文，用于 Guard 层二次校验。
   * 旧 token 可能无此字段，此时 Guard 跳过 audience 校验。
   */
  aud?: TokenAudience;
}

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  private readonly pulseDevAccountEmails: Set<string>;
  private readonly adminLoginPhone: string;

  constructor(
    configService: ConfigService,
    private readonly authLastActiveService: AuthLastActiveService,
    private readonly authMembershipResolverService: AuthMembershipResolverService,
    private readonly authValidateContextService: AuthValidateContextService,
  ) {
    const jwtSecret = configService.get<string>('jwt.secret');
    if (!jwtSecret) {
      throw new Error(
        '[JwtStrategy] jwt.secret 未配置。请设置 JWT_SECRET 环境变量，禁止使用硬编码默认值',
      );
    }

    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: jwtSecret,
    });

    this.pulseDevAccountEmails = new Set(
      (configService.get<string[]>('pulse.devAccountEmails') ?? []).map(
        (email) => email.trim().toLowerCase(),
      ),
    );
    this.adminLoginPhone =
      configService.get<string>('auth.adminLoginPhone') ?? '13619654020';
  }

  async validate(payload: JwtPayload): Promise<AuthenticatedUser> {
    // user / tokenVersion / 会话活性 / 封禁检查合并为 2 次 Redis 往返
    // （1 次 pipeline + 1 次封禁 MGET），判定条件、抛错顺序与异常文案由
    // AuthValidateContextService 原样保留；membership 依赖 user.email，仍是第二拍。
    const { user, currentTokenVersion, sessionActive, membershipRowsRaw } =
      await this.authValidateContextService.load(payload);

    if (!user) {
      throw new UnauthorizedException('用户不存在');
    }

    if ((payload.sessionVersion ?? 0) < currentTokenVersion) {
      throw new UnauthorizedException('登录态已失效，请重新登录');
    }

    // 检查会话是否仍活跃（已被踢下线的会话拒绝访问）
    if (!sessionActive) {
      throw new UnauthorizedException(
        '您的账号已在其他设备登录，当前会话已失效',
      );
    }

    const identity = resolveAuthIdentity(
      user.email,
      payload.phone,
      this.pulseDevAccountEmails,
      this.adminLoginPhone,
    );
    const currentMembership =
      await this.authMembershipResolverService.resolveAuthenticatedMembership(
        payload,
        user.email,
        membershipRowsRaw,
      );

    // 记录活跃时间：请求热路径只做内存节流入队，由 AuthLastActiveService
    // 定时批量 updateMany 落库，不在鉴权链路上占用数据库连接。
    // 当触发更新时，返回值使用本次 now，确保下游拿到的 lastActiveAt 语义为"本次活跃时间"
    const now = new Date();
    const shouldUpdateLastActiveAt =
      !user.lastActiveAt ||
      now.getTime() - user.lastActiveAt.getTime() >
        AUTH_LAST_ACTIVE_THROTTLE_MS;
    if (shouldUpdateLastActiveAt) {
      this.authLastActiveService.touch(user.id, now);
    }

    return {
      id: user.id,
      email: user.email,
      phone: payload.phone,
      name: user.name,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
      lastActiveAt: shouldUpdateLastActiveAt ? now : user.lastActiveAt,
      accountScope: payload.accountScope ?? identity.accountScope,
      currentMembership,
      pulseMode: identity.pulseMode,
      isPulseDeveloper: identity.isPulseDeveloper,
      tokenAudience: payload.aud,
    };
  }
}
