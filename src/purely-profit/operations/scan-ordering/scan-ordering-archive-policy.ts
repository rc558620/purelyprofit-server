import type { ConfigService } from '@nestjs/config';
import { getShanghaiHour } from '../../../shared/shanghai-time.utils';

/** 空闲阈值默认值（日间 / 夜间共用）：最后活动超过该时长即视为可归档。 */
export const DEFAULT_ARCHIVE_IDLE_MS = 2 * 60 * 60 * 1000;
/** 夜间窗口默认起止小时（上海时区）：22:00–06:00，可用配置覆盖。 */
export const DEFAULT_NIGHT_START_HOUR = 22;
export const DEFAULT_NIGHT_END_HOUR = 6;
/** 扫码会话默认有效期（4 小时）：手工录入轮次夜间按同一时长推导等价过期点。 */
export const DEFAULT_SESSION_TTL_MS = 4 * 60 * 60 * 1000;

/** 未完结的手工录入单状态：必须由商家处理，存在时不得自动归档该桌。 */
export const BLOCKING_MANUAL_ENTRY_STATUSES = [
  'pending_acceptance',
  'preparing',
] as const;

/**
 * 仍在履约、不允许自动归档的订单状态。
 *
 * ⚠️ 必须与「已闭环」状态严格区分：早期实现要求「会话内订单全部是 served」才归档，
 * 于是只要该会话里有一笔 rejected（商家拒单 / 系统超时退款）或 completed 订单，
 * 条件就永远不成立 —— 桌台长期停在「用餐中」、served 单永不完结，商家端桌台与
 * C 端订单追踪页都无法收敛（真实故障：A01 滞留一整天，凌晨订单既不在当前订单
 * 也不在历史记录）。已闭环订单（served / completed / rejected / cancelled）
 * 一律不阻塞归档。
 */
export const FULFILLING_ORDER_STATUSES = [
  'pending_payment',
  'pending_acceptance',
  'preparing',
  'refunding',
] as const;

/** 本轮扫描的空闲策略（日间 / 夜间分档）。 */
export interface ArchiveIdlePolicy {
  /** 日间阈值：最后活动超过该时长即归档，不等会话过期。 */
  dayIdleMs: number;
  /** 夜间阈值：会话过期后，最后活动再超过该时长才归档。 */
  nightIdleMs: number;
  /** 夜间窗口起始小时（含）。 */
  nightStartHour: number;
  /** 夜间窗口结束小时（不含）。 */
  nightEndHour: number;
  /** 会话有效期：用于手工录入轮次夜间推导等价过期点。 */
  sessionTtlMs: number;
}

/** 归档空闲判定结果：从 idleSince 起需静默 idleMs 才允许归档。 */
export interface ArchiveIdleDecision {
  idleSince: Date;
  idleMs: number;
}

/** 读取本轮扫描的空闲策略。 */
export const resolveArchiveIdlePolicy = (
  configService: ConfigService,
): ArchiveIdlePolicy => {
  const numberConfig = (key: string, fallback: number): number => {
    const value = configService.get<number>(key);
    return typeof value === 'number' && Number.isFinite(value) && value > 0
      ? value
      : fallback;
  };
  return {
    dayIdleMs: numberConfig(
      'scanOrdering.sessionArchiveIdleMs',
      DEFAULT_ARCHIVE_IDLE_MS,
    ),
    nightIdleMs: numberConfig(
      'scanOrdering.sessionArchiveNightIdleMs',
      DEFAULT_ARCHIVE_IDLE_MS,
    ),
    // 夜间窗口允许 0–23 任意起止（支持 22→6 这类跨零点区间）
    nightStartHour: Math.min(
      23,
      Math.max(
        0,
        configService.get<number>(
          'scanOrdering.sessionArchiveNightStartHour',
        ) ?? DEFAULT_NIGHT_START_HOUR,
      ),
    ),
    nightEndHour: Math.min(
      23,
      Math.max(
        0,
        configService.get<number>('scanOrdering.sessionArchiveNightEndHour') ??
          DEFAULT_NIGHT_END_HOUR,
      ),
    ),
    sessionTtlMs: numberConfig(
      'scanOrdering.sessionTtlMs',
      DEFAULT_SESSION_TTL_MS,
    ),
  };
};

/** 取两个可空时间中较晚的一个；都为 null 时返回 null。 */
const laterOf = (
  left: Date | null | undefined,
  right: Date | null | undefined,
): Date | null => {
  if (!left) return right ?? null;
  if (!right) return left;
  return left > right ? left : right;
};

/**
 * 按「最后活动」落在日间还是夜间窗口计算归档起点与阈值：
 * - 夜间：额外等等价过期点（会话 expiresAt / 手工轮次首单 + TTL），避免夜宵 / 火锅
 *   客人在座时把桌台置空；
 * - 日间：只看最后活动，不等 TTL，避免 4 小时 TTL 拖慢午 / 晚市翻台。
 */
export const resolveArchiveIdleDecision = (
  lastActivityAt: Date,
  expiresAt: Date | null | undefined,
  policy: ArchiveIdlePolicy,
): ArchiveIdleDecision => {
  const activityHour = getShanghaiHour(lastActivityAt.getTime());
  const isNightWindow =
    activityHour >= policy.nightStartHour || activityHour < policy.nightEndHour;
  if (!isNightWindow) {
    return { idleSince: lastActivityAt, idleMs: policy.dayIdleMs };
  }
  return {
    idleSince: laterOf(expiresAt, lastActivityAt) ?? lastActivityAt,
    idleMs: policy.nightIdleMs,
  };
};
