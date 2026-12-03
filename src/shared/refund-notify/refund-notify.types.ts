/**
 * 退款结果回调的「业务处理端口」。
 *
 * 为什么要有这一层：`/club/wechat/refund-callback` 属于 purely-club/payments，
 * 而各业务线的退款落库逻辑分散在各自模块（团购券在 purely-club、扫码点餐在
 * purely-profit）。若让 payments 直接依赖 purely-profit，就形成 club → profit 的反向依赖，
 * 与「purely-profit 依赖 purely-club」的既有分层冲突，还会把整张 profit 依赖图
 * 拉进支付回调的启动路径。
 *
 * 因此这里只定义端口：payments 侧按「退款单号前缀」查注册表，命中则交给业务侧实现，
 * 未命中走各模块自己的默认逻辑（目前是团购券）。注册方在各自模块 onModuleInit 里
 * 自行登记，payments 不认识任何业务实现。
 */

/** 微信退款终态；PROCESSING / UNKNOWN 不落库 */
export type RefundNotifyChannelStatus =
  | 'SUCCESS'
  | 'PROCESSING'
  | 'ABNORMAL'
  | 'CLOSED'
  | 'UNKNOWN';

/** 一次退款结果通知（已验签、已解密） */
export interface RefundNotifyInput {
  /** 商户退款单号（本地 refund_no，幂等键） */
  refundNo: string;
  /** 渠道终态 */
  status: RefundNotifyChannelStatus;
  /** 微信退款单号（可能为空） */
  refundId?: string;
  /** 原支付订单号（out_trade_no），仅用于日志定位 */
  outTradeNo?: string;
}

/**
 * 回调处理结果（同时作为对微信应答的 status）。
 *
 * - `settled`：已落终态（已退款）
 * - `released`：确认未出款并释放占位
 * - `manual`：渠道异常，需人工处理
 * - `skipped`：无需处理（已处理过 / 非终态 / 单号不属于本业务）
 */
export type RefundNotifyOutcome = 'settled' | 'released' | 'manual' | 'skipped';

/** 业务侧退款回调处理器 */
export interface RefundNotifyHandler {
  /** 匹配的退款单号前缀（如扫码点餐的 `SR`）；大小写不敏感 */
  readonly refundNoPrefix: string;
  /** 业务标识，仅用于日志 */
  readonly businessName: string;
  /** 处理终态通知；非终态由调用方拦截，不会传进来 */
  handle(input: RefundNotifyInput): Promise<RefundNotifyOutcome>;
}
