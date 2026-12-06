import { ConflictException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { AuthenticatedUser } from '../../purely-profit/auth/strategies/jwt.strategy';
import { PrismaService } from '../../prisma/prisma.service';
import { buildCacheRefreshTaskKey } from '../../redis/keys';
import {
  buildPulseGrowthAdminPartnerApplicationsCacheKey,
  buildPulseGrowthAdminPayoutsCacheKey,
  buildPulseGrowthAdminPromoDetailCacheKey,
  buildPulseGrowthAdminVersionKey,
} from '../pulse.cache-keys';
import { RefreshableCacheService } from '../../redis/refreshable-cache.service';
import {
  PULSE_ADMIN_PARTNER_APPLICATION_DEFAULT_LIMIT,
  PULSE_ADMIN_PAYOUT_DEFAULT_LIMIT,
  type GetPulseAdminPartnerApplicationsQueryDto,
  type GetPulseAdminPayoutsQueryDto,
  type PulseAdminPartnerApplicationsResponseDto,
  type PulseAdminPayoutsResponseDto,
} from './dto/pulse-growth-admin.dto';
import {
  buildAdminPartnerApplicationsResponse,
  buildAdminPayoutsResponse,
  buildAdminPromoDetailResponseFromAggregates,
  parseAdminPartnerApplicationsCursor,
  parseAdminPayoutsCursor,
  resolvePromoDateRange,
} from './growth-admin.domain';
import type { PulseAdminPromoDetailResponse } from './growth-admin.domain';
import { PulseGrowthAccessService } from './growth-access.service';
import {
  queryAdminPartnerApplications,
  queryAdminPartnerApplicationStats,
  queryAdminPromoPartnerAggregates,
} from './growth-admin.query';
import {
  queryAdminPayouts,
  queryAdminPayoutStats,
} from './growth-admin-payout.query';

const PULSE_GROWTH_ADMIN_CACHE_TTL_SECONDS = 30;
const PULSE_GROWTH_ADMIN_REFRESH_AFTER_MS = 10_000;

@Injectable()
export class PulseGrowthAdminQueryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly refreshableCache: RefreshableCacheService,
    private readonly accessService: PulseGrowthAccessService,
  ) {}

  async getAdminPromoDetail(
    user: AuthenticatedUser,
    rawQuery: Record<string, unknown>,
  ): Promise<PulseAdminPromoDetailResponse> {
    const storeWhere = await this.accessService.buildAdminStoreWhere(user, {
      notFoundMessage: '当前未选中目标商家门店，暂无法查看推广详情',
    });
    const dateRange = resolvePromoDateRange(rawQuery);
    const cacheKey = buildPulseGrowthAdminPromoDetailCacheKey({
      mode: user.pulseMode ?? 'normal',
      scope: this.resolveAdminScope(storeWhere),
      queryMode:
        typeof rawQuery.queryMode === 'string' ? rawQuery.queryMode : undefined,
      date: typeof rawQuery.date === 'string' ? rawQuery.date : undefined,
      startDate:
        typeof rawQuery.startDate === 'string' ? rawQuery.startDate : undefined,
      endDate:
        typeof rawQuery.endDate === 'string' ? rawQuery.endDate : undefined,
    });

    // 日期已下推到 SQL，这里只保留展示层映射；缓存键已包含同一组日期参数。
    return this.refreshableCache.getOrLoadRefreshableJson({
      cacheKey,
      taskKey: buildCacheRefreshTaskKey(cacheKey),
      versionKey: buildPulseGrowthAdminVersionKey(),
      ttlSeconds: PULSE_GROWTH_ADMIN_CACHE_TTL_SECONDS,
      refreshAfterMs: PULSE_GROWTH_ADMIN_REFRESH_AFTER_MS,
      loadValue: async () =>
        buildAdminPromoDetailResponseFromAggregates(
          await queryAdminPromoPartnerAggregates(
            this.prisma,
            this.buildStoreWhereSql(storeWhere),
            dateRange.startAt,
            dateRange.endAt,
          ),
        ),
    });
  }

  async listAdminPartnerApplications(
    user: AuthenticatedUser,
    query: GetPulseAdminPartnerApplicationsQueryDto,
  ): Promise<PulseAdminPartnerApplicationsResponseDto> {
    const where = await this.accessService.buildPartnerApplicationWhere(user);
    const cursorPagination =
      this.resolveAdminPartnerApplicationsCursorPagination(query);
    // 游标页结果唯一：缓存命中率极低，却会让 key 数量随翻页线性膨胀，
    // 与收益流水保持一致，只有首页（无 cursor）走缓存。
    if (query.cursor !== undefined) {
      return this.buildAdminPartnerApplicationsResponse(
        where,
        query,
        cursorPagination,
      );
    }
    const cacheKey = buildPulseGrowthAdminPartnerApplicationsCacheKey({
      mode: user.pulseMode ?? 'normal',
      scope: this.resolveAdminScope(where),
      tab: query.tab,
      cursor: query.cursor,
      limit: cursorPagination.limit,
    });

    return this.refreshableCache.getOrLoadRefreshableJson({
      cacheKey,
      taskKey: buildCacheRefreshTaskKey(cacheKey),
      versionKey: buildPulseGrowthAdminVersionKey(),
      ttlSeconds: PULSE_GROWTH_ADMIN_CACHE_TTL_SECONDS,
      refreshAfterMs: PULSE_GROWTH_ADMIN_REFRESH_AFTER_MS,
      loadValue: () =>
        this.buildAdminPartnerApplicationsResponse(
          where,
          query,
          cursorPagination,
        ),
      refreshValue: () =>
        this.buildAdminPartnerApplicationsResponse(
          where,
          query,
          cursorPagination,
        ),
    });
  }

  async listAdminPayouts(
    user: AuthenticatedUser,
    query: GetPulseAdminPayoutsQueryDto,
  ): Promise<PulseAdminPayoutsResponseDto> {
    const where = await this.accessService.buildAdminPayoutWhere(user);
    const cursorPagination = this.resolveAdminPayoutCursorPagination(query);
    // 同申请列表：游标页不缓存，避免 keyspace 随翻页膨胀。
    if (query.cursor !== undefined) {
      return this.buildAdminPayoutsResponse(where, query, cursorPagination);
    }
    const cacheKey = buildPulseGrowthAdminPayoutsCacheKey({
      mode: user.pulseMode ?? 'normal',
      scope: this.resolveAdminScope(where),
      tab: query.tab,
      cursor: query.cursor,
      limit: cursorPagination.limit,
    });

    return this.refreshableCache.getOrLoadRefreshableJson({
      cacheKey,
      taskKey: buildCacheRefreshTaskKey(cacheKey),
      versionKey: buildPulseGrowthAdminVersionKey(),
      ttlSeconds: PULSE_GROWTH_ADMIN_CACHE_TTL_SECONDS,
      refreshAfterMs: PULSE_GROWTH_ADMIN_REFRESH_AFTER_MS,
      loadValue: () =>
        this.buildAdminPayoutsResponse(where, query, cursorPagination),
      refreshValue: () =>
        this.buildAdminPayoutsResponse(where, query, cursorPagination),
    });
  }

  private async buildAdminPartnerApplicationsResponse(
    where: Awaited<
      ReturnType<PulseGrowthAccessService['buildPartnerApplicationWhere']>
    >,
    query: GetPulseAdminPartnerApplicationsQueryDto,
    cursorPagination: {
      cursor?: { createdAt: Date; id: number };
      limit?: number;
    },
  ): Promise<PulseAdminPartnerApplicationsResponseDto> {
    const [applications, stats] = await Promise.all([
      queryAdminPartnerApplications(this.prisma, {
        where,
        tab: query.tab,
        cursor: cursorPagination.cursor,
        limit: cursorPagination.limit,
      }),
      queryAdminPartnerApplicationStats(this.prisma, where),
    ]);

    return buildAdminPartnerApplicationsResponse({
      applications,
      stats,
      limit: cursorPagination.limit,
    });
  }

  private async buildAdminPayoutsResponse(
    where: Awaited<
      ReturnType<PulseGrowthAccessService['buildAdminPayoutWhere']>
    >,
    query: GetPulseAdminPayoutsQueryDto,
    cursorPagination: {
      cursor?: { appliedAt: Date; id: number };
      limit?: number;
    },
  ): Promise<PulseAdminPayoutsResponseDto> {
    const [withdrawals, stats] = await Promise.all([
      queryAdminPayouts(this.prisma, {
        where,
        tab: query.tab,
        cursor: cursorPagination.cursor,
        limit: cursorPagination.limit,
      }),
      queryAdminPayoutStats(this.prisma, where),
    ]);

    return buildAdminPayoutsResponse({
      withdrawals,
      stats,
      limit: cursorPagination.limit,
    });
  }

  private resolveAdminScope(where: {
    storeId?: unknown;
    id?: unknown;
  }): string {
    if (typeof where.storeId === 'number') {
      return `store:${where.storeId}`;
    }
    if (typeof where.id === 'number') {
      return `store:${where.id}`;
    }

    return `all:${this.accessService.getDevEmailsFingerprint()}`;
  }

  /**
   * 将 Prisma StoreWhereInput 转换为 raw SQL 片段，供 queryAdminPromoPartnerAggregates 使用。
   *
   * 支持两种形态：
   * - 非开发者：`{ id: number }` → `AND s.id = ${id}`
   * - 开发者：`{ owner: { email: { notIn: [...] } } }` → `AND u.email NOT IN (...)`
   *   或 `{ id: { lt: 0 } }`（未配置排除邮箱）→ `AND s.id < 0`（不返回任何行）
   */
  private buildStoreWhereSql(
    storeWhere: Prisma.StoreWhereInput,
  ): Prisma.Sql {
    if (
      typeof storeWhere === 'object' &&
      storeWhere !== null &&
      'id' in storeWhere
    ) {
      const idCondition = storeWhere.id as
        | number
        | { lt?: number };
      if (typeof idCondition === 'number') {
        return Prisma.sql`AND s.id = ${idCondition}`;
      }
      if (
        typeof idCondition === 'object' &&
        idCondition !== null &&
        typeof idCondition.lt === 'number'
      ) {
        return Prisma.sql`AND s.id < ${idCondition.lt}`;
      }
    }

    if (
      typeof storeWhere === 'object' &&
      storeWhere !== null &&
      'owner' in storeWhere
    ) {
      const owner = storeWhere.owner as {
        email?: { notIn?: string[] };
      };
      const notIn = owner.email?.notIn;
      if (Array.isArray(notIn) && notIn.length > 0) {
        return Prisma.sql`AND u.email NOT IN (${Prisma.join(notIn)})`;
      }
    }

    return Prisma.empty;
  }

  private resolveAdminPartnerApplicationsCursorPagination(
    query: GetPulseAdminPartnerApplicationsQueryDto,
  ): {
    cursor?: { createdAt: Date; id: number };
    limit?: number;
  } {
    if (query.cursor === undefined && query.limit === undefined) {
      return {};
    }

    if (query.cursor === undefined) {
      return {
        limit: query.limit ?? PULSE_ADMIN_PARTNER_APPLICATION_DEFAULT_LIMIT,
      };
    }

    const cursor = parseAdminPartnerApplicationsCursor(query.cursor);
    if (!cursor) {
      throw new ConflictException('cursor 格式不合法');
    }

    return {
      cursor,
      limit: query.limit ?? PULSE_ADMIN_PARTNER_APPLICATION_DEFAULT_LIMIT,
    };
  }

  private resolveAdminPayoutCursorPagination(
    query: GetPulseAdminPayoutsQueryDto,
  ): {
    cursor?: { appliedAt: Date; id: number };
    limit?: number;
  } {
    if (query.cursor === undefined && query.limit === undefined) {
      return {};
    }

    if (query.cursor === undefined) {
      return {
        limit: query.limit ?? PULSE_ADMIN_PAYOUT_DEFAULT_LIMIT,
      };
    }

    const cursor = parseAdminPayoutsCursor(query.cursor);
    if (!cursor) {
      throw new ConflictException('cursor 格式不合法');
    }

    return {
      cursor,
      limit: query.limit ?? PULSE_ADMIN_PAYOUT_DEFAULT_LIMIT,
    };
  }
}
