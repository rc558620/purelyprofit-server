import { ConflictException, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { buildClubWechatMemberPhone } from './auth.utils';
import { AuthAccountLookupService } from './auth-account-lookup.service';
import { AuthProfileService } from './auth-profile.service';
import { AuthBanGuardService } from './auth-ban-guard.service';
import { AuthPasswordService } from './auth-password.service';
import { AuthSessionService } from './auth-session.service';
import type { PhoneUserRecord } from './auth-account.types';
import type {
  CreateUserFromWechatParams,
  WechatLoginAuthParams,
} from './auth-password.types';
import { AuthTokenResponseDto } from './dto/auth-token-response.dto';

/**
 * 微信小程序登录即注册服务（purely-club 专用）。
 *
 * 流程：
 * 1. 用 openid 查找已绑定的用户 → 有则刷新微信信息并登录
 *    - 若同时传入了 phone，额外将 wechat_phone 写入数据库（供手机号侧查找）
 * 2. 若 openid 未绑定任何账号，且传入了 phone：
 *    - 尝试用 phone 查找已有的手机号登录账号
 *    - 找到则将 wechat_openid 绑定到该账号（账号合并，手机号和微信共用同一账号）
 * 3. 若均无匹配，以 openid 创建新用户，phone 写入 wechat_phone 字段
 */
@Injectable()
export class AuthWechatLoginService {
  private readonly logger = new Logger(AuthWechatLoginService.name);

  constructor(
    private readonly authAccountLookupService: AuthAccountLookupService,
    private readonly authProfileService: AuthProfileService,
    private readonly authBanGuardService: AuthBanGuardService,
    private readonly authPasswordService: AuthPasswordService,
    private readonly authSessionService: AuthSessionService,
  ) {}

  async wechatLogin(
    params: WechatLoginAuthParams,
  ): Promise<AuthTokenResponseDto> {
    const existingUser =
      await this.authAccountLookupService.findUserByWechatOpenid(params.openid);

    if (existingUser) {
      return this.loginExistingUser(existingUser, params);
    }

    if (params.phone) {
      const mergedToken = await this.tryBindExistingPhoneAccount(params);
      if (mergedToken) return mergedToken;
    }

    return this.registerNewWechatUser(params);
  }

  private async loginExistingUser(
    existingUser: PhoneUserRecord,
    params: WechatLoginAuthParams,
  ): Promise<AuthTokenResponseDto> {
    // 封禁检查必须先于任何写库，避免已封禁账号持续触发资料写入与缓存清理
    await this.authBanGuardService.ensureUserNotBanned(existingUser.id);

    // 纯静默登录只有昵称头像缺失、unionid 与库内一致时完全跳过资料回写，
    // 避免每次冷启动都写库并清掉 JwtStrategy 的 5 分钟用户缓存。
    const unionidChanged =
      params.unionid != null && params.unionid !== existingUser.wechatUnionid;
    if (params.nickname != null || params.avatar != null || unionidChanged) {
      await this.authProfileService.updateWechatProfile(existingUser.id, {
        nickname: params.nickname,
        avatar: params.avatar,
        unionid: params.unionid,
      });
    }

    let phoneForToken = existingUser.phone;
    if (params.phone) {
      const updated = await this.safeUpdateWechatPhone(
        existingUser.id,
        params.phone,
      );
      if (updated) phoneForToken = params.phone;
    }

    return this.authSessionService.signToken(existingUser.id, {
      phone: phoneForToken,
      email: existingUser.email,
      accountScope: 'purely_club',
    });
  }

  private async tryBindExistingPhoneAccount(
    params: WechatLoginAuthParams,
  ): Promise<AuthTokenResponseDto | null> {
    if (!params.phone) return null;

    const phoneUser = await this.authAccountLookupService.findUserByPhone(
      params.phone,
      params.productScope,
    );
    if (!phoneUser) return null;

    try {
      await this.authProfileService.bindWechatToUser(phoneUser.id, {
        openid: params.openid,
        unionid: params.unionid,
        nickname: params.nickname,
        avatar: params.avatar,
        phone: params.phone,
      });
    } catch (error) {
      if (this.isUniqueConstraintError(error)) {
        throw new ConflictException(
          '该微信已绑定其他账号，无法自动合并，请联系客服',
        );
      }
      throw error;
    }

    await this.authBanGuardService.ensureUserNotBanned(phoneUser.id);

    return this.authSessionService.signToken(phoneUser.id, {
      phone: phoneUser.phone,
      email: phoneUser.email,
      accountScope: 'purely_club',
    });
  }

  private async registerNewWechatUser(
    params: WechatLoginAuthParams,
  ): Promise<AuthTokenResponseDto> {
    if (params.phone) {
      await this.authAccountLookupService.assertPhoneNotRegisteredInOtherScope(
        params.phone,
        params.productScope,
      );
    }

    const createParams: CreateUserFromWechatParams = {
      openid: params.openid,
      unionid: params.unionid,
      nickname: params.nickname,
      avatar: params.avatar,
      phone: params.phone,
      productScope: params.productScope,
    };

    return this.createUserOrFindByOpenid(createParams);
  }

  /**
   * 创建微信用户；P2002 时区分「同 openid 并发创建」与「unionid 归属旧账号」：
   * - 能按 openid 查到：直接登录已创建账号；
   * - 查不到但带了 unionid：去掉 unionid 降级重试一次，防止换 AppID 后永久 500。
   */
  private async createUserOrFindByOpenid(
    createParams: CreateUserFromWechatParams,
  ): Promise<AuthTokenResponseDto> {
    try {
      const newUser =
        await this.authPasswordService.createUserFromWechat(createParams);
      return this.authSessionService.signToken(newUser.id, {
        phone:
          createParams.phone ?? buildClubWechatMemberPhone(createParams.openid),
        email: newUser.email,
        accountScope: 'purely_club',
      });
    } catch (error) {
      if (!this.isUniqueConstraintError(error)) throw error;
    }

    const existing = await this.loginByOpenidIfCreated(createParams.openid);
    if (existing) return existing;
    if (!createParams.unionid) {
      throw new ConflictException('微信账号注册冲突，请重新发起登录');
    }

    this.logger.warn(
      `createUserFromWechat openid=${createParams.openid} unionid 唯一冲突，降级不携带 unionid 重试`,
    );
    try {
      const newUser = await this.authPasswordService.createUserFromWechat({
        ...createParams,
        unionid: undefined,
      });
      return this.authSessionService.signToken(newUser.id, {
        phone:
          createParams.phone ?? buildClubWechatMemberPhone(createParams.openid),
        email: newUser.email,
        accountScope: 'purely_club',
      });
    } catch (retryError) {
      if (!this.isUniqueConstraintError(retryError)) throw retryError;
      const resolvedAfterRetry = await this.loginByOpenidIfCreated(
        createParams.openid,
      );
      if (!resolvedAfterRetry) throw retryError;
      return resolvedAfterRetry;
    }
  }

  private async loginByOpenidIfCreated(
    openid: string,
  ): Promise<AuthTokenResponseDto | null> {
    const resolvedUser =
      await this.authAccountLookupService.findUserByWechatOpenid(openid);
    if (!resolvedUser) return null;

    await this.authBanGuardService.ensureUserNotBanned(resolvedUser.id);
    return this.authSessionService.signToken(resolvedUser.id, {
      phone: resolvedUser.phone,
      email: resolvedUser.email,
      accountScope: 'purely_club',
    });
  }

  /**
   * 安全更新 wechatPhone：写入前先检查该手机号是否已被其他用户绑定，
   * 避免 A 用户的 wechatPhone 被覆盖为 B 用户手机号导致账号混淆。
   * 返回 true 表示已写入（调用方才能据此切换 JWT phone）。
   */
  private async safeUpdateWechatPhone(
    userId: number,
    phone: string,
  ): Promise<boolean> {
    const existingHolder =
      await this.authAccountLookupService.findUserByWechatPhone(phone);

    if (existingHolder && existingHolder.id !== userId) {
      // 手机号已被其他用户绑定，不覆盖，记录警告供后续人工客服或身份验证流程处理
      this.logger.warn(
        `wechatPhone 冲突：用户 ${userId} 尝试绑定手机号 ${phone}` +
          `，但该手机号已被用户 ${existingHolder.id}（email=${existingHolder.email}）绑定，已跳过`,
      );
      return false;
    }

    await this.authProfileService.updateWechatPhone(userId, phone);
    return true;
  }

  private isUniqueConstraintError(error: unknown): boolean {
    return (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002'
    );
  }
}
