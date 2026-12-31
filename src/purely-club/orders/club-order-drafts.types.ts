import type { AuthenticatedUser } from '../../purely-profit/auth/strategies/jwt.strategy';
import type { ClubWechatPaymentParamsDto } from './dto/club-order.dto';
import type {
  ClubOrderPaymentChannelValue,
  ClubOrderPaymentConfirmationSourceValue,
  ClubOrderStatusValue,
  ClubOrderTypeValue,
} from './club-order.types';

export interface ClubRechargeOrderMetadata {
  packageId: string | null;
  promotionId: number | null;
  rechargeAmountFen: number;
  bonusAmountFen: number;
  customAmountFen: number | null;
}

export interface ClubServiceOrderMetadata {
  productId: number;
  productName: string;
  /**
   * 本单实际支付方式（下单时固化）。
   *
   * 服务商品历史上只有微信支付，落账链路因此无条件扣储值余额；
   * 现在两种支付方式并存，结算必须按此字段分流：wechat 只记流水/扣库存/发积分，
   * balance 才扣余额。缺失（历史草稿）按 wechat 处理，避免老单被二次扣款。
   */
  paymentMethod?: 'balance' | 'wechat';
  /** 单件原价快照（分）= originalPrice ?? price，未乘购买数量 */
  originalAmountFen: number;
  /** 商品成本价快照（分，下单时固化；空表示商品未设置成本价） */
  costPriceFen: number | null;
  coverImage: string | null;
  /** 单件会员售价（分）= 下单时 product.price，未乘数量，也未乘等级折扣率 */
  memberBaselineFen: number;
  /** 活动折扣竞争胜者 ID（内部字段；会员等级折扣胜出时本单不计该活动核销统计） */
  promotionId: number | null;
  promotionType:
    | 'first_order_discount'
    | 'discount'
    | 'discount_day'
    | 'reduce'
    | null;
  discountRate: number | null;
  /**
   * 元数据优惠金额（分）= (会员售价 product.price − 竞争胜出单价) × 数量 + 整单满减减免额。
   * 基于会员售价口径，不含原价价差与积分抵扣，不等于「原价 − 实付」。
   */
  discountAmountFen: number;
  /** 单件活动折扣优惠金额（分）= product.price − 活动折后单价（未乘数量；等级胜出时亦为理论值） */
  promotionDiscountAmountFen: number;
  /** 会员等级折扣是否在建单竞争中胜出（仅内部结算统计用；true 时活动未实际生效、不计活动统计） */
  memberWins?: boolean;
  /** 总满减减免金额（单位：分） */
  totalReduceFen: number;
  promotionTag: string | null;
  /** 积分抵扣金额（单位：分）；0 表示未使用积分 */
  pointsDeductFen: number;
  /** 实际消耗的积分数量 */
  pointsUsed: number;
  /** 购买数量；默认 1 */
  quantity: number;
}

export interface ClubOrderDraftPayload<
  TMetadata extends object = Record<string, unknown>,
  TOrderType extends ClubOrderTypeValue = ClubOrderTypeValue,
> {
  id: string;
  orderNo: string;
  orderType: TOrderType;
  status: ClubOrderStatusValue;
  storeId: number;
  storeName: string;
  userId: number;
  phone: string;
  customerId: number | null;
  title: string;
  amountFen: number;
  paymentChannel: ClubOrderPaymentChannelValue;
  createdAtMs: number;
  expiresAtMs: number;
  paidAtMs: number | null;
  paymentTransactionId: string | null;
  callbackReceivedAtMs: number | null;
  paymentConfirmationSource: ClubOrderPaymentConfirmationSourceValue | null;
  failureReason: string | null;
  /**
   * 微信支付参数；null 表示本单尚未预下单。
   *
   * 建单传 `prepay: false` 时固定为 null，由
   * `POST /club/orders/service/:orderNo/payment-params` 按需取参后回填。
   */
  paymentParams: ClubWechatPaymentParamsDto | null;
  /**
   * 按需取参已分配过的尝试商户单号（按最近分配在前、新的在前存储并去重）。
   *
   * `club:prepay:attempt-nos:*` Redis 热缓存集合只有 15 分钟 TTL，早于草稿过期；
   * 随草稿持久化（TTL 对齐 2 小时）后，即使热缓存先过期或回调丢失，主动核对仍能找齐旧尝试单号。
   * 仅服务端内部使用，不对前端 DTO 暴露。
   */
  paymentAttemptNos?: string[];
  metadata: TMetadata;
}

export interface ClubOrderPaidObservationOptions {
  paidAtMs?: number;
  paymentTransactionId?: string | null;
  callbackReceivedAtMs?: number | null;
  paymentConfirmationSource?: ClubOrderPaymentConfirmationSourceValue | null;
}

export interface CreateClubOrderDraftParams<
  TMetadata extends object,
  TOrderType extends ClubOrderTypeValue,
> {
  user: AuthenticatedUser;
  orderType: TOrderType;
  storeId: number;
  storeName: string;
  customerId: number | null;
  title: string;
  amountFen: number;
  metadata: TMetadata;
  now: number;
  /**
   * 外部预生成的订单号（与 JSAPI out_trade_no 保持一致）。
   * 不传时 createDraftPayload 自动生成。
   */
  orderNo?: string;
  /**
   * 外部注入的微信支付参数（真实 JSAPI 下单结果）。
   * 不传时 createDraftPayload 会生成 mock 参数（仅用于开发态）。
   */
  paymentParams?: ClubWechatPaymentParamsDto;
  /**
   * 跳过开发态 mock 支付参数（`prepay: false` 建单时传）。
   *
   * 不传时保持历史行为：没有外部参数就生成 mock 参数，
   * 供扫呗/测试链路在前端直接拉起「假收银台」联调。
   */
  skipMockPaymentParams?: boolean;
}
