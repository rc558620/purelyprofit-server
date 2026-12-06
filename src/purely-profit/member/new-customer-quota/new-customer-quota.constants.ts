// 新用户额度常量：计费单价、预警阈值、会员赠送与充值档位（单位统一为「位新客」）

/** 单个新客的微信 getPhoneNumber 调用成本（分）：0.03 元 */
export const NEW_CUSTOMER_QUOTA_UNIT_PRICE_FEN = 3;

/** 首页预警阈值：余额低于该值（位新客）时每天提醒 */
export const NEW_CUSTOMER_QUOTA_WARNING_THRESHOLD = 100;

/** 会员档位键值：与 MembershipPlanCycle 对齐，free 为降级/未开通态 */
export type MembershipPlanGrantKey =
  | 'monthly'
  | 'quarterly'
  | 'yearly'
  | 'lifetime'
  | 'free';

/** 会员档位 → 赠送额度（位新客）；永久同年度，免费不赠送 */
export const PLAN_QUOTA_GRANT: Record<MembershipPlanGrantKey, number> = {
  monthly: 50,
  quarterly: 100,
  yearly: 300,
  lifetime: 300,
  free: 0,
};

/** 会员档位展示名，用于流水说明 */
export const PLAN_QUOTA_GRANT_LABEL: Record<MembershipPlanGrantKey, string> = {
  monthly: '月度会员',
  quarterly: '季度会员',
  yearly: '年度会员',
  lifetime: '永久会员',
  free: '免费会员',
};

/**
 * 可选充值档位（分）：0.1 / 0.2 / 0.3 元
 *
 * 【临时改动 · 测完必须还原】为联调微信支付临时降级，还原时改回 `[1000, 5000, 10000]`
 * 并同步还原 `formatAmountFenToYuanDisplay` 的整数截断实现。
 */
export const RECHARGE_TIER_AMOUNT_FEN = [10, 20, 30] as const;

/** 额度不足业务码：C 端据此提示「联系商家」，前端需同步 */
export const NEW_CUSTOMER_QUOTA_EXHAUSTED_CODE = 'NEW_CUSTOMER_QUOTA_EXHAUSTED';

/** 额度不足提示文案（与 purelyClub 前端展示保持一致） */
export const NEW_CUSTOMER_QUOTA_EXHAUSTED_MESSAGE =
  '新用户额度已用完，当前无法下单，请联系商家';

/**
 * 功能未开放业务码：`newCustomerQuota.enabled=false`（功能下线）时，
 * 商家端与平台端额度接口统一返回该码，前端无需为其新增分支（下线期不再调用）。
 */
export const NEW_CUSTOMER_QUOTA_DISABLED_CODE = 'NEW_CUSTOMER_QUOTA_DISABLED';

/** 功能未开放提示文案 */
export const NEW_CUSTOMER_QUOTA_DISABLED_MESSAGE =
  '新客额度功能已下线，暂未开放';

/** 流水默认返回条数 */
export const DEFAULT_QUOTA_LOG_LIMIT = 20;

/**
 * 顾问锁命名空间：与同库其它 advisory lock 隔离（pg_advisory_xact_lock 的两参数版本）。
 *
 * 用它把「查留痕 → 扣额度 → 写记录」串行化：唯一键已收紧为账号全局唯一，
 * 两个门店**同时**服务同一位新客时会各自扣减，后插入者撞 P2002，而 PostgreSQL
 * 下这会让整笔建单事务 aborted（抛数据库错误而不是额度文案）。锁的键是
 * clubUserId，不同顾客互不阻塞，且随事务提交/回滚自动释放，无需显式解锁。
 */
export const QUOTA_CONSUME_LOCK_NAMESPACE = 4242;
