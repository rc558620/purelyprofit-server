import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import type { PlatformMembershipPlanId } from '../../purely-profit/member/platform-membership/dto/platform-membership-query.dto';
import {
  ensureMembershipPlanDurationsFresh,
  resolveMembershipExpiry,
  resolveMembershipLevel,
} from '../../purely-profit/member/platform-membership/membership-expiry.utils';
import { buildDerivedFinanceAccountStatusWhere } from '../../purely-profit/finance/finance-account.query';
import { buildCacheRefreshTaskKey } from '../../redis/keys';
import { buildPulseSessionNotificationCacheKey } from '../pulse.cache-keys';
import { RefreshableCacheService } from '../../redis/refreshable-cache.service';
import { getShanghaiDayStartMs } from '../../shared/shanghai-time.utils';

const DAY_MS = 86_400_000;
const SESSION_NOTIFICATION_CACHE_TTL_SECONDS = 15;
const SESSION_NOTIFICATION_REFRESH_AFTER_MS = 5_000;

@Injectable()
export class SessionNotificationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly refreshableCache: RefreshableCacheService,
  ) {}

  async countUnreadNotifications(storeId: number): Promise<number> {
    const cacheKey = buildPulseSessionNotificationCacheKey(storeId);
    return this.refreshableCache.getOrLoadRefreshableJson({
      cacheKey,
      taskKey: buildCacheRefreshTaskKey(cacheKey),
      ttlSeconds: SESSION_NOTIFICATION_CACHE_TTL_SECONDS,
      refreshAfterMs: SESSION_NOTIFICATION_REFRESH_AFTER_MS,
      loadValue: () => this.buildUnreadNotificationsCount(storeId),
    });
  }

  private async buildUnreadNotificationsCount(
    storeId: number,
  ): Promise<number> {
    await ensureMembershipPlanDurationsFresh(this.prisma);
    const now = Date.now();
    const todayStart = getDayStart(now);
    const upcomingWindowEnd = getDayEnd(now + DAY_MS * 7);

    const [
      lowStockCount,
      overdueAccountCount,
      pendingWithdrawalCount,
      upcomingLeaveCount,
      expiringSubscription,
    ] = await Promise.all([
      this.countLowStockProducts(storeId),
      this.prisma.financeAccountRecord.count({
        where: buildDerivedFinanceAccountStatusWhere({
          storeId,
          status: 'overdue',
          now,
        }),
      }),
      this.prisma.partnerWithdrawal.count({
        where: { storeId, status: 'pending' },
      }),
      this.prisma.employeeLeave.count({
        where: {
          storeId,
          startDate: {
            gte: new Date(todayStart),
            lte: new Date(upcomingWindowEnd),
          },
        },
      }),
      this.prisma.storeMembershipProfile.findUnique({
        where: { storeId },
        select: { currentPlanId: true, startsAt: true, expiresAt: true },
      }),
    ]);

    return (
      lowStockCount +
      overdueAccountCount +
      pendingWithdrawalCount +
      upcomingLeaveCount +
      (shouldAlertSubscription(
        resolveSubscriptionExpiryMs(expiringSubscription),
        now,
        upcomingWindowEnd,
      )
        ? 1
        : 0)
    );
  }

  /**
   * 统计低库存商品数量。
   *
   * 执行计划说明：
   * - WHERE store_id = $1 AND is_active = true AND stock <= alert_threshold
   * - 预期走 (store_id, is_active) 复合索引 + 过滤 stock 条件
   * - 若 alert_threshold 选择性差，可考虑 (store_id, is_active, stock) 复合索引
   */
  private async countLowStockProducts(storeId: number): Promise<number> {
    const result = await this.prisma.$queryRaw<
      Array<{ count: bigint | number }>
    >`
      SELECT COUNT(*)::bigint AS count
      FROM products
      WHERE store_id = ${storeId}
        AND is_active = true
        AND deleted_at IS NULL
        AND stock <= alert_threshold
    `;

    const count = result[0]?.count ?? 0;
    return typeof count === 'bigint' ? Number(count) : count;
  }
}

function resolveSubscriptionExpiryMs(
  profile: {
    currentPlanId: string | null;
    startsAt: Date | null;
    expiresAt: Date | null;
  } | null,
): number | null {
  if (!profile?.currentPlanId) {
    return null;
  }

  const resolved = resolveMembershipExpiry({
    currentPlanId: profile.currentPlanId as PlatformMembershipPlanId,
    startsAt: profile.startsAt,
    expiresAt: profile.expiresAt,
  });
  const expiresAtMs = resolved.expiresAt?.getTime() ?? null;
  if (expiresAtMs === null) {
    return null;
  }

  // 只有仍在有效期内的订阅才需要临期提醒
  return resolveMembershipLevel({
    currentPlanId: profile.currentPlanId as PlatformMembershipPlanId,
    startsAt: profile.startsAt,
    expiresAt: profile.expiresAt,
  }) !== 'free'
    ? expiresAtMs
    : null;
}

function shouldAlertSubscription(
  expiresAtMs: number | null,
  now: number,
  upcomingWindowEnd: number,
): boolean {
  if (expiresAtMs === null) {
    return false;
  }

  return expiresAtMs >= now && expiresAtMs <= upcomingWindowEnd;
}

function getDayEnd(timestamp: number): number {
  return getShanghaiDayStartMs(timestamp) + 86_400_000 - 1;
}

function getDayStart(timestamp: number): number {
  return getShanghaiDayStartMs(timestamp);
}
