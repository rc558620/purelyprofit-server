// 持卡实例 / 核销流水领域常量：枚举取值即接口契约，DTO / service / 映射层统一引用这里
// 与 Prisma 枚举（cards.prisma）保持一一对应，禁止在业务代码里散写字符串字面量。
import {
  MEMBER_CARD_KIND_VALUES,
  MEMBER_CARD_TIMES_KIND,
  type MemberCardKindValue,
} from './member-card-plan.constants';

export { MEMBER_CARD_KIND_VALUES, MEMBER_CARD_TIMES_KIND };
export type { MemberCardKindValue };

/** 持卡状态：与 purelyProfit 前端 MemberCardStatus 一一对应 */
export const MEMBER_CARD_STATUS_VALUES = [
  'active',
  'expired',
  'exhausted',
  'frozen',
  'refunded',
  'voided',
] as const;

export type MemberCardStatusValue = (typeof MEMBER_CARD_STATUS_VALUES)[number];

/**
 * 允许手动增减次数的状态：生效中，以及次数用尽（加次数后应恢复生效）。
 * 冻结 / 已退款属于资金与合规处置态，走业务后台而不是收银台调次；
 * 已作废是权益终止终态，任何调次都只会让作废语义变得不可解释。
 */
export const MEMBER_CARD_ADJUSTABLE_STATUS_VALUES: readonly MemberCardStatusValue[] =
  ['active', 'exhausted'];

/**
 * 允许门店作废的持卡状态（显式白名单，禁止依赖数据库偶然行为）。
 *
 * - active / expired / exhausted / frozen：权益尚未被资金链路终止，均可作废。
 *   expired / exhausted 虽已自然失效，仍允许作废以登记「线下已协商补偿」这一事实；
 *   frozen 是可恢复的临时态，作废是终态，二者不冲突。
 * - refunded：禁止。已退款表示资金已按支付链路退回，再作废会让同一张卡同时
 *   表达「钱已退」与「权益被门店终止」两种互斥结论。
 * - voided：禁止。作废是幂等终态，重复作废只会产生第二条无意义审计。
 *
 * 卡片来源（gift / migration / staff_issue / club_order）不影响可作废性：
 * 作废只终止权益，不涉及资金，因此赠送卡与历史迁移卡同样允许作废。
 */
export const MEMBER_CARD_VOIDABLE_STATUS_VALUES: readonly MemberCardStatusValue[] =
  ['active', 'expired', 'exhausted', 'frozen'];

/** 持卡终态：不再允许任何状态流转（作废 / 退款 / 冻结均不可再变更） */
export const MEMBER_CARD_TERMINAL_STATUS_VALUES: readonly MemberCardStatusValue[] =
  ['refunded', 'voided'];

/** 持卡来源：C 端下单 / 员工办卡（历史数据） / 赠送 / 历史迁移 */
export const MEMBER_CARD_SOURCE_TYPE_VALUES = [
  'club_order',
  'staff_issue',
  'gift',
  'migration',
] as const;

export type MemberCardSourceTypeValue =
  (typeof MEMBER_CARD_SOURCE_TYPE_VALUES)[number];

/** 流水变更类型 */
export const MEMBER_CARD_CHANGE_TYPE_VALUES = [
  'reserve',
  'consume',
  'release',
  'purchase',
  'refund',
  'expire',
  'adjust',
  'gift',
  'void',
] as const;

export type MemberCardChangeTypeValue =
  (typeof MEMBER_CARD_CHANGE_TYPE_VALUES)[number];

/** 流水状态：仅 reserve 会停留在 pending */
export const MEMBER_CARD_TRANSACTION_STATUS_VALUES = [
  'pending',
  'done',
  'cancelled',
] as const;

export type MemberCardTransactionStatusValue =
  (typeof MEMBER_CARD_TRANSACTION_STATUS_VALUES)[number];

/** 流水操作来源：C 端自助 / 收银台 / 系统任务 */
export const MEMBER_CARD_OPERATOR_TYPE_VALUES = [
  'club',
  'cashier',
  'system',
] as const;

export type MemberCardOperatorTypeValue =
  (typeof MEMBER_CARD_OPERATOR_TYPE_VALUES)[number];

/** 售卡订单状态：与 Prisma MemberCardOrderStatus / 前端 MemberCardOrderStatus 一一对应 */
export const MEMBER_CARD_ORDER_STATUS_VALUES = [
  'unpaid',
  'pending',
  'paid',
  'refunded',
  'cancelled',
  'closed',
] as const;

export type MemberCardOrderStatusValue =
  (typeof MEMBER_CARD_ORDER_STATUS_VALUES)[number];

/** 售卡订单来源渠道：C 端微信 / 线下现金 / 线下微信 / 赠送 */
export const MEMBER_CARD_ORDER_SOURCE_VALUES = [
  'club_wechat',
  'staff_cash',
  'staff_wechat',
  'gift',
] as const;

export type MemberCardOrderSourceValue =
  (typeof MEMBER_CARD_ORDER_SOURCE_VALUES)[number];

/**
 * 可筛选的售卡订单来源。
 *
 * 线下办卡（收银台现金 / 线下微信）能力已下线，不再产生新单据，前端也不再提供该筛选维度；
 * 历史单据仍需在列表里展示来源标签，因此只收紧可筛集合，不删除来源枚举本身。
 */
export const MEMBER_CARD_ORDER_FILTERABLE_SOURCE_VALUES: readonly MemberCardOrderSourceValue[] =
  ['club_wechat', 'gift'];

/** 手动调次的单次绝对值上限：与卡模板次数上限一致，挡住明显误操作 */
export const MEMBER_CARD_ADJUST_TIMES_MAX = 9999;

/** 办卡 / 调次备注长度上限 */
export const MEMBER_CARD_REMARK_MAX_LENGTH = 200;

/**
 * 作废原因长度上限。
 *
 * 与调次备注（200）分开取值：作废原因要进审计流水并可能需要向顾客口头复述，
 * 过长会让人无法核对；同时必须挡住「把整段聊天记录粘进来」这类误操作。
 */
export const MEMBER_CARD_VOID_REASON_MAX_LENGTH = 100;

/** 作废原因最短长度：挡掉「1」「。」这类无法追溯的敷衍输入 */
export const MEMBER_CARD_VOID_REASON_MIN_LENGTH = 2;

/**
 * 售卡订单的「卡片处置状态」筛选值。
 *
 * 这是**卡片聚合口径**，与订单支付状态（MemberCardOrderStatus）完全独立：
 * - none    = 本单关联卡中没有作废卡；
 * - partial = 一单多卡时部分卡被作废（订单仍显示原支付状态，不表示退款）；
 * - all     = 本单关联卡全部被作废。
 */
export const MEMBER_CARD_ORDER_VOID_STATUS_VALUES = [
  'none',
  'partial',
  'all',
] as const;

export type MemberCardOrderVoidStatusValue =
  (typeof MEMBER_CARD_ORDER_VOID_STATUS_VALUES)[number];

/**
 * 售卡订单卡片处置状态的筛选入参。
 *
 * - voided  = 只要含作废卡即命中（partial ∪ all），用于「筛出含作废卡的订单」；
 * - 其余取值与 MEMBER_CARD_ORDER_VOID_STATUS_VALUES 同义。
 */
export const MEMBER_CARD_ORDER_VOID_FILTER_VALUES = [
  'voided',
  'none',
  'partial',
  'all',
] as const;

export type MemberCardOrderVoidFilterValue =
  (typeof MEMBER_CARD_ORDER_VOID_FILTER_VALUES)[number];

/** 持卡列表关键字长度上限（顾客姓名 / 手机号 / 卡号 / 卡名） */
export const MEMBER_CARD_KEYWORD_MAX_LENGTH = 30;

/** 关键字匹配顾客时最多参与的顾客数，避免 IN 列表无限膨胀 */
export const MEMBER_CARD_CUSTOMER_SEARCH_LIMIT = 200;

/** 手机号原始输入长度上限：允许 +86 / 空格写法，由服务层统一归一化后再匹配 */
export const MEMBER_CARD_IDENTIFY_PHONE_MAX_LENGTH = 20;

/** 开台识别：只有「已支付待使用」的团购券算可用，已核销 / 已退款 / 已过期一律不下发 */
export const MEMBER_CARD_IDENTIFY_USABLE_VOUCHER_STATUSES = [
  'pending',
] as const;

/**
 * 开台识别单次最多返回的可用持卡 / 团购券条数。
 * 识别结果直接进收银台下拉，顾客历史资产再多也不允许无上限下发。
 */
export const MEMBER_CARD_IDENTIFY_CARDS_LIMIT = 50;
export const MEMBER_CARD_IDENTIFY_VOUCHERS_LIMIT = 50;

/** 毫秒日长：剩余天数 / 到期时间计算唯一口径 */
export const MEMBER_CARD_DAY_MS = 86_400_000;
