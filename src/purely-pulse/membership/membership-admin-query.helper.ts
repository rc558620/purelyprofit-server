import type { PrismaExecutor } from '../../purely-profit/member/platform-membership/platform-membership.types';
import type {
  PulseAdminMemberLevel,
  PulseAdminMembershipProfileRecord,
  PulseAdminStoreIdentityRecord,
} from './membership.types';
import type { PulseAdminMembersResponseDto } from './dto/pulse-membership-admin-members.response.dto';

// ─── Re-exports for backward compatibility ───────────────────────────────────
export {
  resolveAdminMemberLogsCursorPagination,
  encodeAdminMemberLogsCursor,
} from './membership-admin-cursor.utils';

// ─── Types ───────────────────────────────────────────────────────────────────

export type LegacyPulseAdminMembershipProfileRecord = Omit<
  PulseAdminMembershipProfileRecord,
  'subAccountQuota' | 'pulseSubAccountQuota'
>;

export type PulseAdminMembershipProfileListRecord =
  PulseAdminMembershipProfileRecord & { storeId: number };

// ─── Schema error detection ──────────────────────────────────────────────────

export function isMissingSubAccountQuotaSchemaError(error: unknown): boolean {
  const message =
    error instanceof Error
      ? error.message.toLowerCase()
      : String(error).toLowerCase();

  if (
    !message.includes('sub_account_quota') &&
    !message.includes('subaccountquota')
  ) {
    return false;
  }

  return (
    message.includes('does not exist') ||
    message.includes("doesn't exist") ||
    message.includes('unknown column') ||
    message.includes('no such column') ||
    message.includes('unknown field') ||
    message.includes('column')
  );
}

// ─── In-memory filter matching ───────────────────────────────────────────────

/**
 * 基于过滤后的完整列表构建统计概览。
 *
 * 统计必须吃**分页切片之前**的全量结果，否则「共 X 位 / 活跃」会跟着页大小缩水。
 * cancelled 会员历史上只在注销后短暂出现，不单独计数（对齐前端概览行五个指标）。
 */
/**
 * 无可见门店 / 清单筛选无命中时的空分页结果。
 *
 * 结构与正常分页一致（items 空、total 0、统计归零），前端无需分支处理。
 */
export function buildEmptyAdminMemberListResponse(
  page: number,
  pageSize: number,
): PulseAdminMembersResponseDto {
  return {
    items: [],
    total: 0,
    page,
    pageSize,
    hasMore: false,
    stats: {
      totalCount: 0,
      activeCount: 0,
      inactiveCount: 0,
      bannedCount: 0,
      partnerCount: 0,
    },
  };
}

// ─── Operator display names ──────────────────────────────────────────────────

/**
 * 操作人展示名：realName → name 逐级回落，都没有时不写入 Map（前端兜底）。
 *
 * 审计行只有 `operatorUserId`，由调用方按 id 批量补名（避免逐行回库）。
 */
export async function loadAdminOperatorNames(
  prisma: PrismaExecutor,
  userIds: number[],
): Promise<Map<number, string>> {
  const users = await prisma.user.findMany({
    where: { id: { in: userIds } },
    select: { id: true, name: true, realName: true },
  });

  const nameById = new Map<number, string>();
  for (const user of users) {
    const displayName = user.realName?.trim() || user.name?.trim();
    if (displayName) {
      nameById.set(user.id, displayName);
    }
  }

  return nameById;
}

// ─── Identity resolvers ──────────────────────────────────────────────────────

export function resolveAdminMemberDisplayName(
  store: Pick<PulseAdminStoreIdentityRecord, 'name' | 'owner'>,
): string {
  return store.owner.realName ?? store.owner.name ?? store.name;
}

export function resolveAdminMemberPhone(
  store: Pick<PulseAdminStoreIdentityRecord, 'contactPhone' | 'owner'>,
): string {
  // 1. 门店联系电话（用户手动填写的联系方式）
  const contactPhone = store.contactPhone?.trim();
  if (contactPhone) {
    return contactPhone;
  }

  // 2. 微信授权手机号（微信登录时自动获取的真实手机号）
  const wechatPhone = store.owner.wechatPhone?.trim();
  if (wechatPhone) {
    return wechatPhone;
  }

  // 3. 从 email 中提取手机号（占位邮箱格式：{profit|club}_phone_XXXXXXXXXXX@purelyprofit.local）
  const ownerEmail = store.owner.email.trim().toLowerCase();
  const matchedPhone =
    /(?:profit_|club_)?phone_(\d{11})@purelyprofit\.local$/.exec(ownerEmail);
  return matchedPhone?.[1] ?? '';
}

// maskAdminMemberPhone 已移除：purelyPulse 为商家管理后台，需完整展示用户手机号，不再脱敏。

// ─── Member level mapping ────────────────────────────────────────────────────

/**
 * 将数据库中的会员计划ID + 过期时间映射为 Pulse 管理端的会员等级。
 *
 * ⚠️ 历史数据约定：早期 lifetime 会员在数据库中存储为
 * currentPlanId='yearly' + expiresAt=null。此函数通过此隐式约定
 * 识别 lifetime 会员。新创建的 lifetime 会员已使用 currentPlanId='lifetime'，
 * 不再依赖此约定。
 */
export function toPulseMemberLevel(
  planId: PulseAdminMembershipProfileRecord['currentPlanId'],
  expiresAt: Date | null,
): PulseAdminMemberLevel {
  // 历史数据兼容：yearly + null expiresAt = lifetime
  if (planId === 'yearly' && expiresAt === null) {
    return 'lifetime';
  }

  switch (planId) {
    case 'monthly':
      return 'monthly';
    case 'quarterly':
      return 'quarterly';
    case 'yearly':
      return 'annual';
    case 'lifetime':
      return 'lifetime';
    default:
      return 'free';
  }
}
