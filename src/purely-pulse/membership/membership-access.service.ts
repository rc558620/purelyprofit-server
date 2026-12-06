import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, StaffRole } from '@prisma/client';
import {
  AUTH_MEMBERSHIP_ROWS_CACHE_KEY_PREFIX,
  AUTH_TOKEN_VERSION_KEY_PREFIX,
} from '../../purely-profit/auth/auth.constants';
import { AuthSessionService } from '../../purely-profit/auth/auth-session.service';
import type { AuthenticatedUser } from '../../purely-profit/auth/strategies/jwt.strategy';
import { buildUserRelatedStoreIdsCacheKey } from '../../purely-profit/auth/auth.utils';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { PULSE_DEV_STORE_IDS_CACHE_KEY } from '../pulse.cache-keys';
import { PulseDevModeAccessService } from '../dev-mode/pulse-dev-mode-access.service';
import { PulseStoreContextService } from '../pulse-store-context.service';
import type { PulseTargetStoreSummary } from '../pulse-store-context.types';
import { syncAdminMemberBanReasonCache } from './membership-admin-ban-cache.writer';

/** token-version key 的 TTL（秒），7 天后自动清理 */
const TOKEN_VERSION_TTL_SECONDS = 7 * 24 * 60 * 60;

/** 开发者全量门店 ID 列表的 Redis 缓存 TTL（秒） */
const DEV_STORE_IDS_CACHE_TTL_SECONDS = 30;
const DEV_STORE_IDS_CACHE_KEY = PULSE_DEV_STORE_IDS_CACHE_KEY;

@Injectable()
export class PulseMembershipAccessService {
  private readonly pulseDevAccountEmails: Set<string>;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redisService: RedisService,
    private readonly pulseStoreContextService: PulseStoreContextService,
    private readonly authSessionService: AuthSessionService,
    configService: ConfigService,
  ) {
    this.pulseDevAccountEmails = new Set(
      (configService.get<string[]>('pulse.devAccountEmails') ?? []).map(
        (email) => email.trim().toLowerCase(),
      ),
    );
  }

  isDeveloper(user: AuthenticatedUser): boolean {
    return PulseDevModeAccessService.isDeveloper(user);
  }

  resolveTargetStoreForMembership(
    user: AuthenticatedUser,
    options?: { notFoundMessage?: string },
  ): Promise<PulseTargetStoreSummary> {
    return this.pulseStoreContextService.resolveTargetStoreOrThrow(user, {
      notFoundMessage:
        options?.notFoundMessage ??
        '当前未选中目标商家门店，暂无法使用订阅中心',
    });
  }

  async resolveAdminMemberStoreIds(user: AuthenticatedUser): Promise<number[]> {
    if (this.isDeveloper(user)) {
      // 开发者视角返回全量门店 ID 列表，门店数增长后每次请求都全表扫。
      // 加 30s Redis 缓存后，热路径下不再每次都走 DB。
      const cached = await this.redisService.getJson<number[]>(
        DEV_STORE_IDS_CACHE_KEY,
      );
      if (cached && Array.isArray(cached)) {
        return cached;
      }

      const profiles = await this.prisma.storeMembershipProfile.findMany({
        where: {
          // 免费会员 currentPlanId 为 null，但仍应保留在会员管理列表中。
          // 已注销（deletedAt 非 null）的门店从列表中剔除。
          store: {
            ...this.buildAdminStoreExclusionWhere(),
            deletedAt: null,
          },
        },
        select: {
          storeId: true,
        },
        orderBy: {
          storeId: 'asc',
        },
      });

      const storeIds = profiles.map((profile) => profile.storeId);

      await this.redisService.setJson(
        DEV_STORE_IDS_CACHE_KEY,
        storeIds,
        DEV_STORE_IDS_CACHE_TTL_SECONDS,
      );

      return storeIds;
    }

    if (user.currentMembership?.storeId) {
      return [user.currentMembership.storeId];
    }

    const resolvedStore =
      await this.pulseStoreContextService.resolveTargetStore(user);
    return resolvedStore.store ? [resolvedStore.store.id] : [];
  }

  /**
   * 检查当前用户是否有权限访问指定会员（门店）的管理数据。
   *
   * 在 Pulse 会员管理上下文中，"会员"即"门店"（store），storeId 就是 memberId。
   * 开发者可访问除自身测试门店外的所有门店；普通用户只能访问自己绑定的门店。
   *
   * 调用方若已加载门店行，可传入 `ownerEmail` 复用，避免权限判断再查一次同一个门店。
   */
  async canAccessAdminMember(
    user: AuthenticatedUser,
    storeId: number,
    options?: { ownerEmail?: string },
  ): Promise<boolean> {
    if (this.isDeveloper(user)) {
      return !(await this.isExcludedAdminStore(storeId, options?.ownerEmail));
    }

    if (user.currentMembership?.storeId === storeId) {
      return true;
    }

    const resolvedStore =
      await this.pulseStoreContextService.resolveTargetStore(user);
    return resolvedStore.store?.id === storeId;
  }

  /**
   * 断言当前用户有权限对指定会员（门店）执行管理修改操作。
   *
   * 仅开发者可执行修改操作；非开发者将收到 403 Forbidden。
   */
  async assertAdminMemberMutationAccess(
    user: AuthenticatedUser,
    storeId: number,
  ): Promise<void> {
    if (!this.isDeveloper(user)) {
      throw new ForbiddenException('仅开发者可执行 Pulse 会员管理修改操作');
    }

    const canAccess = await this.canAccessAdminMember(user, storeId);
    if (!canAccess) {
      throw new NotFoundException('会员不存在');
    }
  }

  buildAdminStoreExclusionWhere(): Prisma.StoreWhereInput {
    const excludedEmails = Array.from(this.pulseDevAccountEmails);
    if (excludedEmails.length === 0) {
      return {};
    }

    return {
      owner: {
        email: {
          notIn: excludedEmails,
        },
      },
    };
  }

  /**
   * 开发者测试门店的 owner 邮箱（已小写）。
   *
   * 供需要把排除条件下推到原生 SQL 的取数层使用（如 Pulse 短信账户 join 查询），
   * 语义与 `buildAdminStoreExclusionWhere` 一致。
   */
  listAdminStoreExcludedEmails(): string[] {
    return Array.from(this.pulseDevAccountEmails);
  }

  /**
   * 读取封禁原因。
   *
   * 事实源是 `pulse_member_states`（原先只有 Redis，列表无法按封禁状态下推 SQL）。
   * `banReason` 非 null 即视为已封禁。
   */
  async getAdminMemberBanReason(storeId: number): Promise<string | null> {
    const state = await this.prisma.pulseMemberState.findUnique({
      where: { storeId },
      select: { banReason: true },
    });

    return state?.banReason ?? null;
  }

  /**
   * 写入封禁原因（与门店状态变更同语义：非 null 即封禁）。
   *
   * 库是事实源，Redis 是鉴权热路径的加速层，两边必须同一次操作里都写：
   * 只写库会让 `AuthBanGuardService` 读不到封禁原因，已封禁门店仍可登录。
   */
  async writeAdminMemberBanReason(
    storeId: number,
    reason: string,
  ): Promise<void> {
    const now = new Date();
    await this.prisma.pulseMemberState.upsert({
      where: { storeId },
      create: { storeId, banReason: reason, bannedAt: now },
      update: { banReason: reason, bannedAt: now },
    });
    await syncAdminMemberBanReasonCache(this.redisService, storeId, reason);
  }

  /** 解除封禁：置空原因与时间（没有状态行时无需处理），并清掉 Redis 缓存。 */
  async clearAdminMemberBanReason(storeId: number): Promise<void> {
    await this.prisma.pulseMemberState.updateMany({
      where: { storeId },
      data: { banReason: null, bannedAt: null },
    });
    await syncAdminMemberBanReasonCache(this.redisService, storeId, null);
  }

  async kickAllStoreUsers(storeId: number): Promise<void> {
    const store = await this.prisma.store.findUnique({
      where: { id: storeId },
      select: {
        ownerId: true,
        staffs: {
          where: { isActive: true, userId: { not: null } },
          select: { userId: true },
        },
      },
    });

    if (!store) {
      return;
    }

    const userIds = new Set<number>([store.ownerId]);
    for (const staff of store.staffs) {
      if (staff.userId !== null) {
        userIds.add(staff.userId);
      }
    }

    await this.bumpTokenVersionBatch(Array.from(userIds));

    // 仅 bump token version 只能让旧 access_token 立即失效；
    // 客户端仍持有 30 天有效的 refresh_token，可静默换发新 token 重新上线。
    // 必须同时吊销 refresh token 与活跃会话，才能做到「立即踢下线」。
    const kickedUserIds = Array.from(userIds);
    await Promise.all(
      kickedUserIds.map((userId) =>
        this.authSessionService.removeAllSessions(userId),
      ),
    );

    // 清除鉴权链路缓存，避免注销/封禁后短时间内（缓存 TTL 内）旧会员行
    // 仍作为登录与鉴权上下文放行已注销门店
    await Promise.all(
      kickedUserIds.flatMap((userId) => [
        this.redisService.delByPattern(
          `${AUTH_MEMBERSHIP_ROWS_CACHE_KEY_PREFIX}${userId}:*`,
        ),
        this.redisService.del(buildUserRelatedStoreIdsCacheKey(userId)),
      ]),
    );
  }

  /**
   * 将 Pulse 开发者身份映射为目标门店的 owner 作用域用户。
   *
   * ⚠️ 此方法仅用于 Pulse 管理端代目标门店执行操作（如审批合伙人申请）。
   * 当用户无 currentMembership 时，以 owner 全权限身份代理，这是 Pulse 开发者
   * 观察态的设计意图。非开发者用户调用此方法将在代理前被上游守卫拒绝。
   */
  buildScopedUser(user: AuthenticatedUser, storeId: number): AuthenticatedUser {
    const membership = user.currentMembership ?? {
      staffId: 0,
      storeId,
      role: StaffRole.owner,
      // Pulse 开发者代理目标门店操作时需要 owner 全权限
      permissions: ['*'],
      isActive: true,
      subjectType: 'owner',
      linkedEmployeeId: null,
      subAccountId: null,
      subAccountRole: null,
      subAccountStatus: null,
      subAccountAssigned: false,
      canAccessHome: true,
      canUseHandover: true,
    };

    return {
      ...user,
      currentMembership: {
        ...membership,
        storeId,
      },
    };
  }

  /** 判断门店是否属于开发者自己的测试门店；`ownerEmail` 已加载时不再查库。 */
  private async isExcludedAdminStore(
    storeId: number,
    ownerEmail?: string,
  ): Promise<boolean> {
    if (this.pulseDevAccountEmails.size === 0) {
      return false;
    }

    const email =
      ownerEmail ??
      (
        await this.prisma.store.findUnique({
          where: { id: storeId },
          select: {
            owner: {
              select: {
                email: true,
              },
            },
          },
        })
      )?.owner.email;

    return email
      ? this.pulseDevAccountEmails.has(email.trim().toLowerCase())
      : false;
  }

  private async bumpTokenVersion(userId: number): Promise<void> {
    const key = `${AUTH_TOKEN_VERSION_KEY_PREFIX}${userId}`;
    const rawVersion = await this.redisService.get(key);
    const current = Number.parseInt(rawVersion ?? '0', 10);
    const next = Number.isNaN(current) ? 1 : current + 1;
    await this.redisService.set(key, String(next), TOKEN_VERSION_TTL_SECONDS);
  }

  /**
   * 批量 bump token version，用 Redis Pipeline 替代 N 次独立 GET+SET。
   * 先 MGET 批量读取所有当前版本，计算 next 后用 Pipeline 批量 SET。
   */
  private async bumpTokenVersionBatch(userIds: number[]): Promise<void> {
    if (userIds.length === 0) {
      return;
    }

    const keys = userIds.map((id) => `${AUTH_TOKEN_VERSION_KEY_PREFIX}${id}`);

    // 一次 MGET 读取所有当前版本
    const rawVersions = await this.redisService.mgetJson<string>(keys);

    // 用 Pipeline 批量 SET 新版本
    const client = this.redisService.getClient();
    const pipeline = client.pipeline();
    for (let i = 0; i < userIds.length; i++) {
      const rawVersion = rawVersions[i];
      // mgetJson 会尝试 JSON.parse，纯数字字符串 parse 后还是 string
      const rawStr = rawVersion !== null ? String(rawVersion) : null;
      const current = Number.parseInt(rawStr ?? '0', 10);
      const next = Number.isNaN(current) ? 1 : current + 1;
      pipeline.set(keys[i], String(next), 'EX', TOKEN_VERSION_TTL_SECONDS);
    }
    await pipeline.exec();
  }
}
