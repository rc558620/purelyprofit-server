import { PLATFORM_MEMBERSHIP_PLAN_IDS } from '../../purely-profit/member/platform-membership/dto/platform-membership-query.dto';
import { LIFETIME_PLAN_DISPLAY_NAME } from '../../purely-profit/member/platform-membership/platform-membership.constants';

export const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 「在线」判定窗口（ms）。
 *
 * `users.last_active_at` 由鉴权链路异步写入，写入节流 5 分钟、用户信息缓存 TTL 5 分钟，
 * 因此活跃账号在库里的值最坏滞后约 10 分钟 —— 取 10 分钟窗口可保证「正在使用的账号
 * 稳定显示在线」，又不会把早已离线的人一直显示为在线。
 */
export const MEMBER_ONLINE_WINDOW_MS = 10 * 60 * 1000;

/**
 * 管理端「追加期数」可选档位（× 1 / × 2 / × 3 / × 6 / × 12）的上限。
 *
 * 时长与新客额度都按它叠加（年度 × 2 = 730 天 / 600 位新客），
 * 后端对超出上限的异常值按 1 期处理，防止接口被直接调大赠送额度。
 */
export const MAX_MEMBERSHIP_PERIOD_COUNT = 12;

export const PURCHASE_BONUS_POINTS: Record<
  (typeof PLATFORM_MEMBERSHIP_PLAN_IDS)[number],
  number
> = {
  monthly: 0,
  quarterly: 300,
  yearly: 1500,
  lifetime: 0,
};

/**
 * 运营后台（purelyPulse）的档位展示名：lifetime 统一展示「AGES会员」。
 *
 * 历史订单 / 日志快照里可能仍存着「永久会员」「ages会员」等旧称，读取时统一归一，
 * 避免旧名称在会员详情、记录列表里透出。
 */
export function resolvePulsePlanDisplayName(
  planId: string | null | undefined,
  planName?: string | null,
): string {
  const trimmedName = typeof planName === 'string' ? planName.trim() : '';
  if (
    planId === 'lifetime' ||
    trimmedName.includes('永久') ||
    trimmedName.toUpperCase().includes('AGES')
  ) {
    return LIFETIME_PLAN_DISPLAY_NAME;
  }

  return trimmedName;
}
