import { Injectable, NotFoundException } from '@nestjs/common';
import type { AuthenticatedUser } from '../../purely-profit/auth/strategies/jwt.strategy';
import { PrismaService } from '../../prisma/prisma.service';
import { buildCacheRefreshTaskKey } from '../../redis/keys';
import {
  buildPulseSessionBootstrapCacheKey,
  buildPulseSessionBootstrapVersionKeyByStore,
} from '../pulse.cache-keys';
import { RefreshableCacheService } from '../../redis/refreshable-cache.service';
import { PulseStoreContextService } from '../pulse-store-context.service';
import type { PulseSessionBootstrapResponseDto } from './dto/session-bootstrap.dto';
import { SessionNotificationService } from './session-notification.service';
import { ensureMembershipPlanDurationsFresh } from '../../purely-profit/member/platform-membership/membership-expiry.utils';
import type { MembershipProfileRow, UserProfileRow } from './session.types';
import {
  buildMembershipDto,
  buildStoreDto,
  buildUserDto,
} from './session.utils';

const SESSION_BOOTSTRAP_CACHE_TTL_SECONDS = 15;
const SESSION_BOOTSTRAP_REFRESH_AFTER_MS = 5_000;

@Injectable()
export class SessionBootstrapService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly refreshableCache: RefreshableCacheService,
    private readonly pulseStoreContextService: PulseStoreContextService,
    private readonly sessionNotificationService: SessionNotificationService,
  ) {}

  async bootstrap(
    user: AuthenticatedUser,
  ): Promise<PulseSessionBootstrapResponseDto> {
    const resolvedStore =
      await this.pulseStoreContextService.resolveTargetStore(user);
    const targetStore = resolvedStore.store;
    const hasSelectedStore = targetStore !== null;
    const cacheKey = buildPulseSessionBootstrapCacheKey(
      user.id,
      user.pulseMode ?? 'normal',
      targetStore?.id ?? null,
    );

    return this.refreshableCache.getOrLoadRefreshableJson({
      cacheKey,
      taskKey: buildCacheRefreshTaskKey(cacheKey),
      // 门店侧写操作（会籍 / 合伙人）只 INCR 该门店版本号即可失效整族缓存；
      // 未选门店时没有门店维度数据，不挂版本键（用户维度失效仍走模式删除）。
      versionKey: targetStore
        ? buildPulseSessionBootstrapVersionKeyByStore(targetStore.id)
        : undefined,
      ttlSeconds: SESSION_BOOTSTRAP_CACHE_TTL_SECONDS,
      refreshAfterMs: SESSION_BOOTSTRAP_REFRESH_AFTER_MS,
      loadValue: async () => {
        if (targetStore) {
          await ensureMembershipPlanDurationsFresh(this.prisma);
        }
        // 用户资料、会籍与未读通知互不依赖，一次性并发取回；
        // 原先先 await 用户查询再 Promise.all，白等一个往返。
        const [profileUser, membership, unreadNotificationCount] =
          await Promise.all([
            this.findProfileUserOrThrow(user.id),
            targetStore
              ? this.findMembershipSummary(targetStore.id)
              : Promise.resolve(null),
            targetStore
              ? this.sessionNotificationService.countUnreadNotifications(
                  targetStore.id,
                )
              : Promise.resolve(0),
          ]);

        return {
          mode: user.pulseMode ?? 'normal',
          user: buildUserDto(profileUser, user.phone),
          store: targetStore ? buildStoreDto(targetStore) : null,
          membership: buildMembershipDto(membership),
          unreadNotificationCount,
          targetStoreSelected: hasSelectedStore,
          hasOnboarded: hasSelectedStore,
        } satisfies PulseSessionBootstrapResponseDto;
      },
    });
  }

  private async findProfileUserOrThrow(
    userId: number,
  ): Promise<UserProfileRow> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        name: true,
        avatar: true,
        realName: true,
        idNumber: true,
      },
    });

    if (!user) {
      throw new NotFoundException('用户不存在');
    }

    return user;
  }

  private async findMembershipSummary(
    storeId: number,
  ): Promise<MembershipProfileRow | null> {
    // 原先先查 profile 再串行二跳查 order 的 planName，缓存未命中时多一个 DB 往返。
    // 这里用 LATERAL JOIN 把两步合并为一次查询：profile 本身是 storeId 唯一行，
    // lateral 子查询对 profile.current_plan_id 做 top-1 已支付订单查找。
    const rows = await this.prisma.$queryRaw<
      Array<{
        currentPlanId: string | null;
        planName: string | null;
        startsAt: Date | null;
        expiresAt: Date | null;
      }>
    >`SELECT
        smp.current_plan_id AS "currentPlanId",
        smp.starts_at AS "startsAt",
        smp.expires_at AS "expiresAt",
        mo.plan_name AS "planName"
      FROM store_membership_profiles smp
      LEFT JOIN LATERAL (
        SELECT plan_name
        FROM store_membership_orders
        WHERE store_id = smp.store_id
          AND status = 'paid'::"MembershipOrderStatus"
          AND plan_id = smp.current_plan_id
        ORDER BY created_at DESC, id DESC
        LIMIT 1
      ) mo ON true
      WHERE smp.store_id = ${storeId}`;

    if (rows.length === 0) {
      return null;
    }

    const row = rows[0];
    return {
      currentPlanId: row.currentPlanId,
      planName: row.planName,
      startsAt: row.startsAt,
      expiresAt: row.expiresAt,
    };
  }
}
