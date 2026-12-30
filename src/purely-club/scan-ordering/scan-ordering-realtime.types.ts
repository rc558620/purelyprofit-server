/**
 * 扫码点餐实时事件的协议类型（Redis 频道消息体 + 各事件的 payload 结构）。
 * 与 `scan-ordering-realtime.service.ts` 分离，避免服务文件被 payload 定义撑大。
 */

export type RealtimeEvent =
  | 'order.created'
  | 'order.status_changed'
  | 'service_call.created'
  | 'service_call.updated'
  | 'voucher_order.created'
  | 'voucher_order.confirmed'
  | 'voucher_order.status_changed'
  | 'self_order.created'
  | 'self_order.status_changed'
  | 'space_session.settled'
  | 'space_session.auto_checkout_failed'
  | 'space_session.live_preview';

/** Redis 频道内传输的实时消息体（JSON 序列化后的形状）。 */
export interface RealtimeMessage {
  event: RealtimeEvent;
  payload: Record<string, unknown>;
}

/**
 * 内部 Redis 传输专用的批量事件名（绝不作为 Socket.IO 事件名发给前端）。
 * Worker 收到后本地逐项展开为 `space_session.live_preview` 再分发。
 */
export const SPACE_LIVE_PREVIEW_BATCH_EVENT =
  'space_session.live_preview_batch' as const;

/** Redis 发布层允许的事件标识（业务事件 + 内部批量 envelope 标识）。 */
export type RealtimePublishEvent =
  | RealtimeEvent
  | typeof SPACE_LIVE_PREVIEW_BATCH_EVENT;

/** 内部批量预览 envelope 的 payload（仅 Redis 内部传输，不直接下发客户端）。 */
export interface SpaceSessionLivePreviewBatchPayload {
  storeId: number;
  items: SpaceSessionLivePreviewPayload[];
}

/** 取餐号状态（与门店取餐设置一致）。 */
export type RealtimePickupNumberStatus =
  | 'assigned'
  | 'called'
  | 'completed'
  | 'cancelled'
  | null;

/** 取餐号相关字段，订单创建/状态变更事件共用。 */
export interface RealtimePickupFields {
  /** 取餐号（新增可选字段，兼容旧客户端）。 */
  pickupNumber?: number | null;
  pickupNumberLabel?: string | null;
  pickupNumberStatus?: RealtimePickupNumberStatus;
  pickupCalledAt?: string | null;
  pickupCompletedAt?: string | null;
  /** 门店语音播报开关只读快照（后端门店配置为准，C 端据此决定是否弹取餐通知）。 */
  pickupVoiceEnabled?: boolean;
}

/** 扫码点餐订单状态变更事件。 */
export interface OrderStatusChangedPayload extends RealtimePickupFields {
  storeId: number;
  orderId: number;
  sessionId: number | null;
  /** 订单乐观锁版本；状态变更事件提供，历史兼容事件可不提供。 */
  version?: number;
  status: string;
  paymentStatus: string;
  fulfillmentStatus: string;
  refundSucceededAt?: string | null;
}

/** 扫码点餐订单创建事件。 */
export interface OrderCreatedPayload extends RealtimePickupFields {
  storeId: number;
  orderId: number;
  sessionId: number | null;
  /** 订单乐观锁版本；创建事件可不提供，状态变更事件会提供真实版本。 */
  version?: number;
  status: string;
  paymentStatus: string;
  fulfillmentStatus: string;
  // ── 以下为商家端「新订单通知」展示用的可选快照字段（旧客户端无感，向后兼容） ──
  /** 业务订单号（商家端通知展示 / 去处理定位） */
  orderNo?: string;
  /** 桌位名称（商家端通知展示；未指定桌台时为 null） */
  tableName?: string | null;
  /** 位置展示串（楼层 · 区域 · 桌位，与服务呼叫通知口径一致；未指定桌台时为 null） */
  locationLabel?: string | null;
  /** 商品行摘要（商家端通知展示） */
  items?: Array<{ productName: string; quantity: number }>;
  /** 应付金额（分，商家端通知展示「金额：¥xx」） */
  amountFen?: number;
  /** 订单备注（商家端通知展示） */
  remark?: string | null;
  /** 下单时间 ISO（商家端通知展示） */
  createdAt?: string;
}

/** 团购券新订单创建（purelyClub 支付成功后广播，商家端全局通知）。 */
export interface VoucherOrderCreatedPayload {
  /** 门店 ID */
  storeId: number;
  /** 业务订单号 */
  orderNo: string;
  /** 团购券码 */
  voucherCode: string;
  /** 顾客姓名 */
  guestName: string | null;
  /** 客人电话 */
  guestPhone: string | null;
  /** 商品名称 */
  productName: string;
  /** 商品分类名（团购券类型，如小包/中包） */
  categoryName: string | null;
  /** 购买数量 */
  quantity: number;
  /** 实付金额（分，商家端通知展示「金额：¥xx」） */
  paidAmountFen: number;
  /** 下单备注（用户购买时填写，可为空） */
  remark: string | null;
  /** 下单时间 ISO */
  createdAt: string;
}

/** 团购券订单商家确认（仅记录确认信息，不改变订单状态）。 */
export interface VoucherOrderConfirmedPayload {
  /** 门店 ID */
  storeId: number;
  /** 业务订单号 */
  orderNo: string;
  /** 确认时间 ISO */
  confirmedAt: string;
  /** 确认操作员姓名 */
  confirmedByStaffName: string;
}

/** 团购券订单状态变更（开台核销 used / 商家拒绝退款 refunded）。 */
export interface VoucherOrderStatusChangedPayload {
  /** 门店 ID */
  storeId: number;
  /** 业务订单号 */
  orderNo: string;
  /** 团购券码 */
  voucherCode: string;
  /**
   * 新状态：
   * - refunding：退款已受理、渠道未回终态（券已锁定，但仍可回源刷新）
   * - pending：退款占位被释放，订单回到可操作
   * - used / refunded：终态
   */
  status: 'pending' | 'used' | 'refunded' | 'refunding';
  /** 使用时间 ISO */
  usedAt?: string;
  /** 使用门店名称 */
  usedStoreName?: string;
  /** 退款时间 ISO（status=refunded 时携带） */
  refundAt?: string;
  /** 拒绝时间 ISO（商家拒绝退款时携带） */
  rejectedAt?: string;
  /** 拒绝操作员姓名（商家拒绝退款时携带） */
  rejectedByStaffName?: string | null;
  /**
   * 是否只发给 C 端订单房间。
   *
   * 团购券落账时商家端已经收到 `voucher_order.created`（新单通知 + 列表刷新），
   * 再往门店房间发一次状态变更只会让商家端多打一次列表接口。
   */
  customerOnly?: boolean;
}

/** 服务呼叫创建事件。 */
export interface ServiceCallCreatedPayload {
  storeId: number;
  sessionId: number;
  serviceCallId: number;
  type: string;
  remark: string | null;
}

/** 服务呼叫状态更新事件。 */
export interface ServiceCallUpdatedPayload {
  storeId: number;
  sessionId: number;
  serviceCallId: number;
  status: string;
}

/** 自助下单新订单（purelyClub 支付成功后广播，商家端右下角弹窗）。 */
export interface SelfOrderCreatedPayload {
  /** 门店 ID */
  storeId: number;
  /** 订单 ID */
  orderId: number;
  /** 业务订单号（SF 前缀） */
  orderNo: string;
  /** 空间会话 ID（商家端点击跳转空间详情） */
  sessionId: number;
  /** 空间 ID */
  spaceId: number;
  /** 空间名称 */
  spaceName: string;
  /** 商品行摘要 */
  items: Array<{ productName: string; quantity: number }>;
  /** 应付金额（分） */
  amountFen: number;
  /** 订单备注 */
  remark: string | null;
  /** 支付时间 ISO（支付成功入账后才广播，恒有值） */
  paidAt?: string;
  /** 下单时间 ISO */
  createdAt?: string;
}

/** 自助下单结账进度变更（目前仅随房结账完成后推送，settledAt 非空表示已随房结账）。 */
export interface SelfOrderStatusChangedPayload {
  storeId: number;
  orderId: number;
  orderNo: string;
  sessionId: number;
  spaceId: number;
  paymentStatus: string;
  settledAt: string | null;
  version: number;
}

/**
 * 空间会话结账完成（手动结账 / 倒计时到期自动结账共用）。
 *
 * 商家端据此立即回源刷新房态：自动结账由后台定时任务触发，
 * 没有前端请求可以承载响应，只能靠这条广播通知页面。
 */
export interface SpaceSessionSettledPayload {
  /** 门店 ID */
  storeId: number;
  /** 空间会话 ID */
  sessionId: number;
  /** 空间 ID */
  spaceId: number;
  /** 空间名称（通知展示） */
  spaceName: string;
  /** 结算合计（元，负值表示应退） */
  totalAmount: number;
  /** 触发来源：auto=倒计时到期自动结账，manual=收银手动结账 */
  source: 'auto' | 'manual';
  /** 结账时间 ISO */
  settledAt: string;
}

/**
 * 空间会话实时金额预览（仅推给对应门店 space-store 房间）。
 *
 * 只含前端展示所需字段，不含商品明细、顾客信息等敏感数据；
 * `asOf` 用于前端丢弃乱序/过期推送。
 */
export interface SpaceSessionLivePreviewPayload {
  /** 门店 ID */
  storeId: number;
  /** 空间会话 ID */
  sessionId: number;
  /** 服务端预览计算时点（毫秒时间戳） */
  asOf: number;
  /** 当前计费总分钟数 */
  durationMinutes: number;
  /** 时长文案 */
  durationLabel: string;
  /** 时间费用（元） */
  timeCost: number;
  /** 商品费用（元） */
  itemsCost: number;
  /** 续费抵扣（元） */
  renewDeduction: number;
  /** 预付款抵扣（元） */
  prepaidDeduction: number;
  /** 自助下单已在线支付抵扣（元） */
  selfOrderDeduction: number;
  /** 开台团购券券面金额（元） */
  voucherConsumption: number;
  /** 空间套餐真实已付金额（元） */
  packageConsumption: number;
  /** 待付总金额（元） */
  totalAmount: number;
  /** 台位费计费口径 */
  timeFeeMode?: string;
  /** 倒计时台位费口径 */
  countdownFeeMode?: string;
}

/**
 * 倒计时自动结账失败（后台扫描重试用尽仍失败时广播）。
 *
 * 自动结账失败没有前端请求可以承载错误，只能靠这条广播让收银知道
 * 「这个会话到点了但没结成功」，避免房态一直卡在「使用中」无人处理。
 */
export interface SpaceSessionAutoCheckoutFailedPayload {
  /** 门店 ID */
  storeId: number;
  /** 空间会话 ID */
  sessionId: number;
  /** 空间 ID */
  spaceId: number;
  /** 空间名称（提示展示） */
  spaceName: string;
  /** 失败原因（已截断的面向收银文案，不含堆栈） */
  reason: string;
  /** 失败时间 ISO */
  failedAt: string;
}
