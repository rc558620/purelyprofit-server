import { Logger, UnauthorizedException } from '@nestjs/common';
import { MEMBERSHIP_ACCESS_MESSAGES } from './platform-membership-access.messages';
import {
  isMissingSubAccountQuotaSchemaError,
  type StoreMembershipProfileSnapshot,
} from './platform-membership-access.shared';
import type { PrismaExecutor } from './platform-membership.types';

const logger = new Logger('PlatformMembershipAccessProfileLoader');

/**
 * 读取门店会员档案。
 *
 * storeId 非法或数据库缺少 `sub_account_quota` 字段时统一抛 401：此时无法判定
 * 真实权益，任何「降级放行」都会让门店在存量数据上获得错误能力，因此必须拒绝。
 */
export async function loadStoreMembershipProfileSnapshot(
  executor: PrismaExecutor,
  storeId: number,
): Promise<StoreMembershipProfileSnapshot | null> {
  const normalizedStoreId = Number(storeId);
  if (!Number.isInteger(normalizedStoreId) || normalizedStoreId <= 0) {
    throw new UnauthorizedException(
      MEMBERSHIP_ACCESS_MESSAGES.membershipContextNotReady,
    );
  }

  try {
    return await executor.storeMembershipProfile.findUnique({
      where: { storeId: normalizedStoreId },
      select: {
        currentPlanId: true,
        previousPlanId: true,
        startsAt: true,
        expiresAt: true,
        subAccountQuota: true,
      },
    });
  } catch (error: unknown) {
    if (!isMissingSubAccountQuotaSchemaError(error)) {
      throw error;
    }

    logger.warn(MEMBERSHIP_ACCESS_MESSAGES.membershipContextNotReadyWarning);
    throw new UnauthorizedException(
      MEMBERSHIP_ACCESS_MESSAGES.membershipContextNotReady,
    );
  }
}

/**
 * 安全读取 pulse_sub_account_quota，迁移未执行时优雅降级为 null。
 * 该方法仅用于子账号功能路径，不影响认证/能力检查等关键链路。
 */
export async function loadPulseSubAccountQuotaSafe(
  executor: PrismaExecutor,
  storeId: number,
): Promise<number | null> {
  try {
    const row = await executor.storeMembershipProfile.findUnique({
      where: { storeId },
      select: { pulseSubAccountQuota: true },
    });
    return row?.pulseSubAccountQuota ?? null;
  } catch (error: unknown) {
    if (!isMissingSubAccountQuotaSchemaError(error)) {
      throw error;
    }
    return null;
  }
}
