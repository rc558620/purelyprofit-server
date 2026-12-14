import type {
  ClampedHistoryRange,
  HistoryRange,
  MembershipRuleSnapshot,
} from './platform-membership-access.shared';
import type { PrismaExecutor } from './platform-membership.types';

type MembershipRuleLimitResolver = (
  snapshot: MembershipRuleSnapshot,
) => number | null;

type MembershipRuleFeatureResolver = (
  snapshot: MembershipRuleSnapshot,
) => boolean;

type CountQuotaErrorMessageBuilder = (
  limit: number,
  currentCount: number,
) => string;

export interface EnsureCountQuotaAvailableParams {
  storeId: number;
  /** 读取会员规则与计数的执行器；传入事务客户端时与业务写入保持同一事务 */
  executor?: PrismaExecutor;
  getLimit: MembershipRuleLimitResolver;
  getCurrentCount: () => Promise<number>;
  buildErrorMessage: CountQuotaErrorMessageBuilder;
}

export interface EnsureFeatureEnabledParams {
  storeId: number;
  callerIsSubAccount: boolean;
  isEnabled: MembershipRuleFeatureResolver;
  errorMessage: string;
}

/** 一次读档后可在本次请求内复用的历史区间裁剪器 */
export interface HistoryRangeClamper {
  clamp(range: HistoryRange): ClampedHistoryRange;
}

/**
 * 会员访问上下文：一次读档产出的「规则快照 + 历史区间裁剪器」。
 *
 * 子账号不读档（`snapshot` 为 null），语义与 `ensureFeatureEnabled` /
 * `getHistoryWindowStart` 对子账号的提前返回保持一致。
 */
export interface MembershipAccessContext extends HistoryRangeClamper {
  snapshot: MembershipRuleSnapshot | null;
}
