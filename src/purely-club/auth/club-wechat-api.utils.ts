import { InternalServerErrorException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';

/** 调用微信服务端接口的超时（毫秒） */
export const WECHAT_API_TIMEOUT_MS = 5_000;
/** 瞬时错误（网络抖动 / 微信 -1 / 45011）重试前的短退避（毫秒） */
export const WECHAT_RETRY_DELAY_MS = 200;
/** 单个微信接口的最大尝试次数（1 次首试 + 1 次重试，禁止无限重试） */
export const WECHAT_API_MAX_ATTEMPTS = 2;
export const WECHAT_USER_AGENT = 'purelyprofit-server/1.0';

/** 网络异常 / 超时 / 非 JSON 响应专用内部标记，用于触发有限次数重试 */
export class WechatNetworkException extends Error {
  constructor(cause?: unknown) {
    super('WeChat network request failed');
    this.name = 'WechatNetworkException';
    this.cause = cause;
  }
}

export const getRequiredWechatConfig = (
  configService: ConfigService,
  key: string,
): string => {
  const value = configService.get<string>(key);
  if (!value?.trim()) {
    throw new InternalServerErrorException(
      `环境变量 ${key} 未配置，无法发起微信登录`,
    );
  }
  return value.trim();
};

/** 微信侧可重试错误：-1 系统繁忙、45011 接口分钟级限流 */
export const isRetryableWechatErrcode = (
  errcode: number | undefined,
): boolean => errcode === -1 || errcode === 45011;

/** access_token 失效 / 非法：属于服务端凭据问题，应清缓存重换而非责怪用户 */
export const isAccessTokenInvalidErrcode = (
  errcode: number | undefined,
): boolean => errcode === 40001 || errcode === 40014;

/** 手机号授权 phoneCode 无效、过期或已使用（40163） */
export const isPhoneCodeInvalidErrcode = (
  errcode: number | undefined,
): boolean => errcode === 40029 || errcode === 40163;

export const sleepMs = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
