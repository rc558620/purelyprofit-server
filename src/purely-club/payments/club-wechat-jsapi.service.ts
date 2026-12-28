/**
 * ClubWechatJsapiService
 *
 * 封装微信支付 JSAPI 下单（v3）接口调用：
 *   - 直连模式：  POST /v3/pay/transactions/jsapi
 *   - 服务商模式：POST /v3/pay/partner/transactions/jsapi
 *
 * 认证方式：WECHATPAY2-SHA256-RSA2048（商户私钥签名）
 * 返回值：前端调起微信支付所需的 ClubWechatPaymentParamsDto
 *
 * 依赖：
 *   - ClubWechatPayIdentityService  解析本次收款身份（签名商户号 / 子商户号 / AppID / 回调地址）
 *                                   —— 门店收款配置只经它读取，本服务不直接查库
 *   - ClubWechatPayHttpService      私钥加载、鉴权头、请求超时与错误解析（与查单 / 关单 / 退款共用）
 *
 * ⚠️ 凭据口径（务必看清，历史上这里写错过）：**证书序列号与私钥一律取全局/服务商配置，
 * 不是门店配置**；门店只提供「收款商户号（服务商模式下为子商户号）」。服务商模式下
 * 签名主体是服务商商户号（sp_mchid），真实收款方由 sub_mchid 指定。
 *
 * 门店未配置收款时抛出带 `STORE_PAY_CONFIG_MISSING` 业务码的异常，
 * 前端据此提示「该门店暂不支持在线充值」，而不是笼统的「支付失败」。
 */
import { randomBytes } from 'node:crypto';
import {
  Injectable,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import type { ClubWechatPaymentParamsDto } from '../orders/dto/club-order.dto';
import type { ClubWechatPayTarget } from './club-wechat-pay-identity.service';
import { ClubWechatPayIdentityService } from './club-wechat-pay-identity.service';
import { ClubWechatPayHttpService } from './club-wechat-pay-http.service';
import {
  buildAppIdMchIdMismatchError,
  buildStorePayConfigMissingError,
  isAppIdMchIdMismatch,
} from './club-wechat-pay.errors';

/** JSAPI 下单路径：直连模式 */
const STORE_JSAPI_ORDER_PATH = '/v3/pay/transactions/jsapi';
/** JSAPI 下单路径：服务商模式 */
const PARTNER_JSAPI_ORDER_PATH = '/v3/pay/partner/transactions/jsapi';
/** 上海时区偏移（毫秒），用于输出不依赖进程 TZ 的 +08:00 时间 */
const SHANGHAI_OFFSET_MS = 8 * 60 * 60_000;

/** 格式化为微信下单要求的秒级 RFC3339 时间（yyyy-MM-DDTHH:mm:ss+08:00） */
export function formatWechatTimeExpire(date: Date): string {
  return `${new Date(date.getTime() + SHANGHAI_OFFSET_MS).toISOString().slice(0, 19)}+08:00`;
}

export interface WechatJsapiOrderRequest {
  storeId: number;
  orderNo: string;
  description: string;
  amountFen: number;
  openid: string;
  /**
   * 微信支付结束时间（对应下单 `time_expire`）。建议传入本地订单 expiresAt，
   * 避免本地已过期而微信侧预下单仍可支付；不传时保持微信默认有效期。
   */
  timeExpire?: Date;
  /**
   * 同一请求内已经解析好的收款身份（缺配前置校验刚解析出来的那一份）。
   *
   * 传入即跳过身份解析，省掉一次门店收款配置读库 + apiV3Key 解密。
   * ⚠️ 只在**同一个请求**内传递：跨请求复用会让「配置刚变更」不生效。
   */
  target?: ClubWechatPayTarget;
}

interface WechatJsapiPrePayResponse {
  prepay_id?: string;
}

@Injectable()
export class ClubWechatJsapiService {
  private readonly logger = new Logger(ClubWechatJsapiService.name);

  constructor(
    private readonly wechatPayHttpService: ClubWechatPayHttpService,
    private readonly identityService: ClubWechatPayIdentityService,
  ) {}

  /**
   * 解析「门店现在能否真的收下这笔钱」，缺失时抛统一的业务异常。
   *
   * 下单前显式调用：门店没配收款时不要等微信返回错误再翻译，
   * 那样前端只能拿到通用「支付失败」，用户不知道是门店侧问题。
   *
   * 判定口径（含直连模式必须配 APIv3 密钥）全部收敛在
   * {@link ClubWechatPayIdentityService.resolvePayableTarget}，
   * 本服务不再自己读门店收款配置——同一份配置读两遍纯属浪费，
   * 且「谁能收款」的判定必须有唯一真相源。
   *
   * @returns 已解析的收款身份：调用方可在同一请求内把它传给
   *          {@link createJsapiPaymentParams} 的 `target`，避免重复解析。
   */
  async resolvePayableTargetOrThrow(
    storeId: number,
  ): Promise<ClubWechatPayTarget> {
    const target = await this.identityService.resolvePayableTarget(storeId);
    if (!target) {
      this.logger.warn(
        `门店 ${storeId} 未配置可用的微信收款，拒绝创建在线支付订单`,
      );
      throw buildStorePayConfigMissingError();
    }
    return target;
  }

  /**
   * 向微信统一下单 v3 接口请求 prepay_id，并组装前端拉起支付所需的签名参数。
   */
  async createJsapiPaymentParams(
    params: WechatJsapiOrderRequest,
  ): Promise<ClubWechatPaymentParamsDto> {
    const target =
      params.target ?? (await this.resolvePayableTargetOrThrow(params.storeId));

    /*
     * 私钥加载（首次是磁盘读，之后是进程内缓存）与预下单（远程 HTTP）互不依赖，
     * 并行执行可省掉一段串行等待。预下单失败时 Promise.all 直接 reject，
     * 私钥加载没有副作用，不会留下脏状态。
     */
    const [privateKeyPem, prepayId] = await Promise.all([
      this.wechatPayHttpService.loadPrivateKeyPem(target.mode),
      this.requestPrepayId({
        target,
        orderNo: params.orderNo,
        storeId: params.storeId,
        description: params.description,
        amountFen: params.amountFen,
        openid: params.openid,
        timeExpire: params.timeExpire,
      }),
    ]);

    // 启用 sub_appid 后，实际调起支付的是该小程序，paySign 必须用它的 appId
    const paySignAppId = target.subAppId ?? target.appId;
    return this.buildJsapiPaymentParams(paySignAppId, prepayId, privateKeyPem);
  }

  // ─── 统一下单请求 ─────────────────────────────────────────────────────────

  private async requestPrepayId(opts: {
    target: ClubWechatPayTarget;
    orderNo: string;
    storeId: number;
    description: string;
    amountFen: number;
    openid: string;
    timeExpire?: Date;
  }): Promise<string> {
    const urlPath =
      opts.target.mode === 'partner'
        ? PARTNER_JSAPI_ORDER_PATH
        : STORE_JSAPI_ORDER_PATH;
    const body = this.buildOrderBody(opts);

    const result =
      await this.wechatPayHttpService.request<WechatJsapiPrePayResponse>({
        method: 'POST',
        urlPath,
        mchId: opts.target.signMchId,
        credential: opts.target.mode,
        body,
      });

    if (result.ok) {
      const prepayId = result.data?.prepay_id;
      if (!prepayId) {
        throw new InternalServerErrorException(
          '微信支付返回数据异常，prepay_id 为空',
        );
      }
      return prepayId;
    }

    // 结构化日志：门店维度定位配置问题必须能看到「签名主体 + 真实收款商户号」与微信错误码
    this.logger.error(
      `微信下单失败 orderNo=${opts.orderNo} storeId=${opts.storeId} mode=${opts.target.mode} ` +
        `signMchId=${opts.target.signMchId} settleMchId=${opts.target.settleMchId} ` +
        `appId=${opts.target.appId} subAppId=${opts.target.subAppId ?? '-'} ` +
        `httpStatus=${result.status} wechatCode=${result.code ?? 'UNKNOWN'} message=${result.message}`,
    );

    /*
     * appid 与商户号未绑定属于「门店配置缺一环」，不是平台故障：
     * 抛 500 会让前端只能提示「支付失败」，把可修复的配置问题伪装成系统异常。
     * 这里升级为带稳定业务码的 400，前端可直接提示「联系平台完成 AppID 授权」。
     */
    if (isAppIdMchIdMismatch(result.code, result.message)) {
      throw buildAppIdMchIdMismatchError();
    }

    throw new InternalServerErrorException(
      `微信支付下单失败：${result.message || '请联系客服'}`,
    );
  }

  /**
   * 组装下单请求体。
   *
   * 服务商模式两种口径：
   * - 未配置 sub_appid：sp_appid + sp_mchid + sub_mchid + payer.sp_openid
   *   （sp_appid 即 purelyClub 小程序，与服务商号同主体）。
   * - 配置 sub_appid：额外带 sub_appid，payer 改用 sub_openid
   *   （sp_appid 为服务商自有 AppID，付款用户 openid 来自另一主体的小程序）。
   * ⚠️ appid 与 openid 必须成对：sp_appid 配 sp_openid，sub_appid 配 sub_openid，
   * 交叉传值会被微信判为参数错误或「下单账号与支付账号不一致」。
   */
  private buildOrderBody(opts: {
    target: ClubWechatPayTarget;
    orderNo: string;
    description: string;
    amountFen: number;
    openid: string;
    timeExpire?: Date;
  }): string {
    const common = {
      description: opts.description,
      out_trade_no: opts.orderNo,
      notify_url: opts.target.notifyUrl,
      ...(opts.timeExpire
        ? { time_expire: formatWechatTimeExpire(opts.timeExpire) }
        : {}),
      amount: { total: opts.amountFen, currency: 'CNY' },
    };

    if (opts.target.mode === 'partner') {
      const { subAppId } = opts.target;
      return JSON.stringify({
        ...common,
        sp_appid: opts.target.appId,
        sp_mchid: opts.target.signMchId,
        ...(subAppId ? { sub_appid: subAppId } : {}),
        sub_mchid: opts.target.settleMchId,
        payer: subAppId
          ? { sub_openid: opts.openid }
          : { sp_openid: opts.openid },
      });
    }

    return JSON.stringify({
      ...common,
      appid: opts.target.appId,
      mchid: opts.target.settleMchId,
      payer: { openid: opts.openid },
    });
  }

  // ─── 前端支付参数组装 ──────────────────────────────────────────────────────

  /**
   * 根据 prepay_id 组装前端 wx.requestPayment 所需的签名参数
   *
   * 签名消息格式（微信官方规范，4 行 + 末尾换行）：
   *   {appId}\n{timestamp}\n{nonceStr}\n{package}\n
   *
   * 算法：RSA-SHA256，输出 Base64
   *
   * ⚠️ appId 必须与**下单及实际调起支付所用的**完全一致：未启用 sub_appid 时是
   * sp_appid，启用后是 sub_appid；不一致时小程序能拉起但会被微信直接拒绝。
   */
  private buildJsapiPaymentParams(
    appId: string,
    prepayId: string,
    privateKeyPem: string | null,
  ): ClubWechatPaymentParamsDto {
    const timeStamp = String(Math.floor(Date.now() / 1000));
    const nonceStr = randomBytes(16).toString('hex');
    const packageStr = `prepay_id=${prepayId}`;

    const signMessage = `${appId}\n${timeStamp}\n${nonceStr}\n${packageStr}\n`;
    const paySign = this.wechatPayHttpService.signWithRsa(
      signMessage,
      privateKeyPem,
    );

    return {
      timeStamp,
      nonceStr,
      package: packageStr,
      signType: 'RSA',
      paySign,
    };
  }
}
