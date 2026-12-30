/**
 * ClubWechatAuthService
 *
 * 封装微信小程序登录凭证与手机号接口：
 *   GET  https://api.weixin.qq.com/sns/jscode2session
 *   POST https://api.weixin.qq.com/wxa/business/getuserphonenumber
 *
 * 不持久化用户数据，也不直接缓存 access_token（缓存委托给 ClubWechatAccessTokenService）。
 */
import { CLUB_AUTH_ERROR_CODE, clubAuthError } from './club-auth.errors';
import {
  Injectable,
  InternalServerErrorException,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ClubWechatAccessTokenService } from './club-wechat-access-token.service';
import {
  getRequiredWechatConfig,
  isAccessTokenInvalidErrcode,
  isPhoneCodeInvalidErrcode,
  isRetryableWechatErrcode,
  sleepMs,
  WechatNetworkException,
  WECHAT_API_MAX_ATTEMPTS,
  WECHAT_API_TIMEOUT_MS,
  WECHAT_RETRY_DELAY_MS,
  WECHAT_USER_AGENT,
} from './club-wechat-api.utils';

export interface WechatCode2SessionResult {
  openid: string;
  unionid?: string;
  /** session_key 仅用于服务端解密，不暴露给前端 */
  sessionKey: string;
}

export interface WechatPhoneNumberResult {
  /** 用户真实手机号（E.164 格式，如 +8613800138000） */
  phoneNumber: string;
  /** 去除 +86 前缀的纯数字手机号（如 13800138000） */
  purePhoneNumber: string;
}

interface WechatCode2SessionRawResponse {
  openid?: string;
  unionid?: string;
  session_key?: string;
  errcode?: number;
  errmsg?: string;
}

interface WechatGetPhoneNumberRawResponse {
  errcode: number;
  errmsg: string;
  phone_info?: {
    phoneNumber: string;
    purePhoneNumber: string;
    countryCode: string;
  };
}

@Injectable()
export class ClubWechatAuthService {
  private readonly logger = new Logger(ClubWechatAuthService.name);

  constructor(
    private readonly configService: ConfigService,
    private readonly accessTokenService: ClubWechatAccessTokenService,
  ) {}

  /**
   * 用微信小程序 code 换取 openid / unionid / session_key。
   * 网络异常与微信 -1 / 45011 做一次短退避重试；40029 / 40163 返回 401。
   */
  async code2session(code: string): Promise<WechatCode2SessionResult> {
    const appId = getRequiredWechatConfig(this.configService, 'wechat.appId');
    const appSecret = getRequiredWechatConfig(
      this.configService,
      'wechat.appSecret',
    );
    const url = new URL('https://api.weixin.qq.com/sns/jscode2session');
    url.searchParams.set('appid', appId);
    url.searchParams.set('secret', appSecret);
    url.searchParams.set('js_code', code);
    url.searchParams.set('grant_type', 'authorization_code');

    const raw = await this.withTransientRetry(
      'code2session',
      () =>
        this.requestJson<WechatCode2SessionRawResponse>(url.toString(), {
          method: 'GET',
        }),
      (res) => isRetryableWechatErrcode(res.errcode),
    );

    if (raw.errcode) {
      if (isPhoneCodeInvalidErrcode(raw.errcode)) {
        throw new UnauthorizedException(
          clubAuthError(
            CLUB_AUTH_ERROR_CODE.AUTH_WECHAT_CODE_INVALID,
            '微信登录凭证无效或已过期，请重新发起微信授权',
          ),
        );
      }

      // errmsg 只落服务端日志，不向客户端透传三方原始报错（防止内部细节泄露）
      this.logger.error(
        `微信 code2session 返回错误 errcode=${raw.errcode}: ${raw.errmsg ?? ''}`,
      );
      throw new InternalServerErrorException(
        '微信登录服务暂时不可用，请稍后重试',
      );
    }

    if (!raw.openid || !raw.session_key) {
      this.logger.error(
        `微信 code2session 返回数据异常，openid=${Boolean(raw.openid)}, session_key=${Boolean(raw.session_key)}`,
      );
      throw new InternalServerErrorException(
        '微信登录返回数据异常，请稍后重试',
      );
    }

    return {
      openid: raw.openid,
      unionid: raw.unionid,
      sessionKey: raw.session_key,
    };
  }

  /**
   * 用微信手机号授权 code 换取用户真实手机号。
   * - 40001 / 40014：服务端 access_token 失效，清缓存重换新 token 后重试一次；
   * - 40029 / 40163：用户 phoneCode 无效 / 过期 / 已用，返回 401；
   * - 其余三方异常：500，但不向客户端泄露微信原始 errmsg。
   */
  async getPhoneNumber(phoneCode: string): Promise<WechatPhoneNumberResult> {
    let accessToken = await this.accessTokenService.getAccessToken();
    let raw = await this.requestPhoneNumberWithRetry(phoneCode, accessToken);

    if (isAccessTokenInvalidErrcode(raw.errcode)) {
      this.logger.warn(
        `微信 access_token 已失效（errcode=${raw.errcode}），清理缓存并换新 token 重试一次`,
      );
      await this.accessTokenService.invalidateAccessTokenIfCurrent(accessToken);
      accessToken = await this.accessTokenService.getAccessToken();
      raw = await this.requestPhoneNumberWithRetry(phoneCode, accessToken);

      if (isAccessTokenInvalidErrcode(raw.errcode)) {
        this.logger.error(
          `刷新后微信 access_token 仍无效 errcode=${raw.errcode}: ${raw.errmsg ?? ''}`,
        );
        throw new InternalServerErrorException(
          '微信服务暂时不可用，请稍后重试',
        );
      }
    }

    if (raw.errcode !== 0) {
      if (isPhoneCodeInvalidErrcode(raw.errcode)) {
        throw new UnauthorizedException(
          clubAuthError(
            CLUB_AUTH_ERROR_CODE.AUTH_WECHAT_PHONE_CODE_INVALID,
            '手机号授权凭证无效或已过期，请重新授权',
          ),
        );
      }

      this.logger.error(
        `微信 getPhoneNumber 返回错误 ${raw.errcode}: ${raw.errmsg ?? ''}`,
      );
      throw new InternalServerErrorException('获取手机号失败，请稍后重试');
    }

    if (!raw.phone_info?.purePhoneNumber) {
      this.logger.error(
        `微信 getPhoneNumber 返回数据异常，phone_info=${Boolean(raw.phone_info)}, errcode=${raw.errcode ?? 'none'}`,
      );
      throw new InternalServerErrorException(
        '获取手机号返回数据异常，请稍后重试',
      );
    }

    return {
      phoneNumber: raw.phone_info.phoneNumber,
      purePhoneNumber: raw.phone_info.purePhoneNumber,
    };
  }

  private requestPhoneNumberWithRetry(
    phoneCode: string,
    accessToken: string,
  ): Promise<WechatGetPhoneNumberRawResponse> {
    const url = `https://api.weixin.qq.com/wxa/business/getuserphonenumber?access_token=${accessToken}`;
    return this.withTransientRetry(
      'getPhoneNumber',
      () =>
        this.requestJson<WechatGetPhoneNumberRawResponse>(url, {
          method: 'POST',
          body: JSON.stringify({ code: phoneCode }),
        }),
      (res) => isRetryableWechatErrcode(res.errcode),
    );
  }

  private async withTransientRetry<T>(
    label: string,
    operation: () => Promise<T>,
    isRetryable: (result: T) => boolean,
  ): Promise<T> {
    for (let attempt = 1; attempt <= WECHAT_API_MAX_ATTEMPTS; attempt += 1) {
      try {
        const result = await operation();
        if (!isRetryable(result) || attempt === WECHAT_API_MAX_ATTEMPTS) {
          return result;
        }
        this.logger.warn(
          `微信 ${label} 返回可重试错误（第 ${attempt} 次），${WECHAT_RETRY_DELAY_MS}ms 后重试`,
        );
      } catch (error) {
        if (!(error instanceof WechatNetworkException)) throw error;
        if (attempt === WECHAT_API_MAX_ATTEMPTS) break;
        this.logger.warn(
          `微信 ${label} 网络请求异常（第 ${attempt} 次），${WECHAT_RETRY_DELAY_MS}ms 后重试`,
        );
      }

      await sleepMs(WECHAT_RETRY_DELAY_MS);
    }

    throw new InternalServerErrorException('微信服务暂时不可用，请稍后重试');
  }

  private async requestJson<T>(
    url: string,
    init: { method: 'GET' | 'POST'; body?: string },
  ): Promise<T> {
    try {
      const response = await fetch(url, {
        method: init.method,
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': WECHAT_USER_AGENT,
        },
        ...(init.body !== undefined ? { body: init.body } : {}),
        signal: AbortSignal.timeout(WECHAT_API_TIMEOUT_MS),
      });
      return (await response.json()) as T;
    } catch (error) {
      throw new WechatNetworkException(error);
    }
  }
}
