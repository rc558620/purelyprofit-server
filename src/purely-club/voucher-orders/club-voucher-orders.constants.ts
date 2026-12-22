// 纯利宝团购券订单：错误文案常量

/** 商品不存在或已下架 */
export const CLUB_VOUCHER_PRODUCT_NOT_FOUND_MESSAGE = '商品不存在或已下架';

/** 商品不是团购券商品，不能走团购券下单 */
export const CLUB_VOUCHER_PRODUCT_NOT_VOUCHER_MESSAGE =
  '该商品不支持团购券购买';

/** 顾客档案不存在 */
export const CLUB_VOUCHER_CUSTOMER_NOT_FOUND_MESSAGE = '会员档案不存在';

/** 团购券订单不存在 */
export const CLUB_VOUCHER_ORDER_NOT_FOUND_MESSAGE = '团购券订单不存在';

/** 当前状态不允许核销 */
export const CLUB_VOUCHER_VERIFY_NOT_ALLOWED_MESSAGE = '当前订单状态不允许核销';

/** 下单报价已变化，需重新确认最新报价 */
export const CLUB_VOUCHER_QUOTE_CHANGED_MESSAGE =
  '商品价格或套餐已变化，请刷新最新报价后重新支付';

/** 本次下单意图已终止（用户已换新意图下单），迟到的旧请求必须中止 */
export const CLUB_VOUCHER_INTENT_TERMINATED_MESSAGE =
  '本次下单已终止，请重新下单';

/** 餐饮团购券禁止顾客自助核销，需到店由店员录入核销 */
export const CLUB_VOUCHER_SELF_VERIFY_FORBIDDEN_MESSAGE =
  '餐饮团购券需到店由店员核销，不支持自助核销';

/** 餐饮套餐内容未配置或当前不可售 */
export const CLUB_VOUCHER_PACKAGE_NOT_AVAILABLE_MESSAGE =
  '套餐内容暂不可售，请稍后重试';

/** 团购券已过期（前端可能尚未触发惰性翻转，此处按 expiresAt 判定） */
export const CLUB_VOUCHER_VERIFY_EXPIRED_MESSAGE = '团购券已过期，无法核销';

/** 当前状态不允许退款 */
export const CLUB_VOUCHER_REFUND_NOT_ALLOWED_MESSAGE = '当前订单状态不允许退款';

/** 团购券已过期，不允许退款（与过期券不可核销保持同一语义） */
export const CLUB_VOUCHER_REFUND_EXPIRED_MESSAGE = '团购券已过期，无法退款';

/** 团购券已开台使用，禁止用户端退款 */
export const CLUB_VOUCHER_REFUND_USED_SESSION_MESSAGE =
  '该团购券已开台使用，无法退款';

/** 餐饮团购券已核销并绑定扫码点餐单，禁止退款 */
export const CLUB_VOUCHER_REFUND_USED_SCAN_ORDER_MESSAGE =
  '该团购券已核销并绑定扫码点餐单，无法退款';

/** 退款已受理但渠道尚未返回成功：不能再发起，也不能当成已退款 */
export const CLUB_VOUCHER_REFUND_PROCESSING_MESSAGE =
  '退款处理中，请稍后在订单记录查看';

/** 渠道明确退款失败（关闭 / 异常 / 无此退款单）：可重试 */
export const CLUB_VOUCHER_REFUND_FAILED_MESSAGE = '退款未成功，请稍后重试';

/** 渠道退款请求结果未知（网络 / 签名 / 5xx）：不能假设未退款 */
export const CLUB_VOUCHER_REFUND_UNKNOWN_MESSAGE =
  '退款结果未确认，请稍后重试；如重复扣款请联系客服';

/** 商品库存不足 */
export const CLUB_VOUCHER_STOCK_NOT_ENOUGH_MESSAGE = '商品库存不足';

/** 空间团购套餐已暂停销售（总开关关闭只拦新售，不拦已售券查询/开台/结账/退款） */
export const CLUB_VOUCHER_SPACE_PACKAGE_DISABLED_MESSAGE =
  '空间团购套餐已暂停销售，请稍后重试';

/** 单次下单最大购买数量（数量为后续金额乘算因子，封顶避免越界） */
export const CLUB_VOUCHER_MAX_QUANTITY = 99;

/** 单次下单最大到店人数 */
export const CLUB_VOUCHER_MAX_PERSON_COUNT = 99;
