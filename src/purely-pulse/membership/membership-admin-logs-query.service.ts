import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { AuthenticatedUser } from '../../purely-profit/auth/strategies/jwt.strategy';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import type { GetPulseAdminMemberLogsQueryDto } from './dto/pulse-membership-admin-logs.request.dto';
import type {
  PulseAdminMemberBeanLogsResponseDto,
  PulseAdminMemberBeanLogsStatsDto,
  PulseAdminMemberPointsLogsResponseDto,
  PulseAdminMemberPointsLogsStatsDto,
} from './dto/pulse-membership-admin-logs.response.dto';
import { PulseMembershipAccessService } from './membership-access.service';
import {
  buildPulseAdminBeanLogItem,
  buildPulseAdminPointsLogItem,
} from './membership-admin-member-logs.builder';
import {
  encodeAdminMemberLogsCursor,
  resolveAdminMemberLogsCursorPagination,
} from './membership-admin-query.helper';
import {
  buildBeanLogsWhere,
  buildPointsLogsWhere,
} from './membership-admin-logs-where.helper';

/** 统计为 null 时的兜底：分页失败也不让概览卡拿到 undefined。 */
const EMPTY_BEAN_LOGS_STATS: PulseAdminMemberBeanLogsStatsDto = {
  totalRecords: 0,
  adminAdjustCount: 0,
  withdrawCount: 0,
  promoRewardCount: 0,
};

const EMPTY_POINTS_LOGS_STATS: PulseAdminMemberPointsLogsStatsDto = {
  totalRecords: 0,
  adminAdjustCount: 0,
  todayChangeCount: 0,
};

/**
 * 流水统计 Redis 缓存 TTL（秒）。
 *
 * 游标分页每翻一页都会重新请求接口，统计卡片的数字在同一筛选条件下不会变。
 * 加 30s TTL 后，翻页时不重复执行 groupBy 统计。
 *
 * 原先进程内 Map 缓存无法跨实例共享，多副本部署时每个副本各跑一遍 groupBy。
 * 改为 Redis 后所有副本共享同一份缓存。
 */
const LOGS_STATS_CACHE_TTL_SECONDS = 30;

@Injectable()
export class PulseMembershipAdminLogsQueryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly accessService: PulseMembershipAccessService,
    private readonly redisService: RedisService,
  ) {}

  /**
   * 积分流水：Tab、关键词与游标全部下推到数据库。
   *
   * 前端改成游标分页（PullRefreshLoadMore）后每页只有一页数据，
   * 本地过滤 / 本地计数会退化成「只筛已加载的那一页」，因此过滤与统计都必须在这里完成。
   */
  async listAdminPointsLogs(
    user: AuthenticatedUser,
    query: GetPulseAdminMemberLogsQueryDto,
  ): Promise<PulseAdminMemberPointsLogsResponseDto> {
    const result = await this.listAdminLogs(
      user,
      query,
      async (storeIds, cursorPagination) =>
        this.prisma.storeMembershipPointsLog.findMany({
          where: buildPointsLogsWhere(query, storeIds, cursorPagination.cursor),
          select: {
            id: true,
            storeId: true,
            source: true,
            changeType: true,
            changeAmount: true,
            description: true,
            expireAt: true,
            createdAt: true,
            store: {
              select: {
                name: true,
                contactPhone: true,
                owner: {
                  select: {
                    email: true,
                    name: true,
                    realName: true,
                    avatar: true,
                    wechatPhone: true,
                  },
                },
              },
            },
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          ...(cursorPagination.limit !== undefined
            ? { take: cursorPagination.limit + 1 }
            : {}),
        }),
      // 与纯利豆同口径：统计吃「同筛选、不含游标」的完整结果集
      async (storeIds) =>
        this.countPointsLogsStats(buildPointsLogsWhere(query, storeIds, null)),
    );

    return {
      items: result.items.map(buildPulseAdminPointsLogItem),
      hasMore: result.hasMore,
      nextCursor: result.nextCursor,
      stats: result.stats ?? EMPTY_POINTS_LOGS_STATS,
    };
  }

  async listAdminBeanLogs(
    user: AuthenticatedUser,
    query: GetPulseAdminMemberLogsQueryDto,
  ): Promise<PulseAdminMemberBeanLogsResponseDto> {
    const result = await this.listAdminLogs(
      user,
      query,
      async (storeIds, cursorPagination) =>
        this.prisma.storePartnerBeanLog.findMany({
          where: buildBeanLogsWhere(query, storeIds, cursorPagination.cursor),
          select: {
            id: true,
            storeId: true,
            source: true,
            changeAmount: true,
            description: true,
            relatedPromoRecordId: true,
            relatedUser: true,
            createdAt: true,
            store: {
              select: {
                name: true,
                contactPhone: true,
                owner: {
                  select: {
                    email: true,
                    name: true,
                    realName: true,
                    avatar: true,
                    wechatPhone: true,
                  },
                },
              },
            },
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          ...(cursorPagination.limit !== undefined
            ? { take: cursorPagination.limit + 1 }
            : {}),
        }),
      // 统计必须吃「同筛选、不含游标」的完整结果集：分页后前端只有一页数据，
      // 由前端自己 count 会让概览卡数字随加载量变化（member-list 的 stats 同口径）
      async (storeIds) =>
        this.countBeanLogsStats(buildBeanLogsWhere(query, storeIds, null)),
    );

    return {
      items: result.items.map(buildPulseAdminBeanLogItem),
      hasMore: result.hasMore,
      nextCursor: result.nextCursor,
      stats: result.stats ?? EMPTY_BEAN_LOGS_STATS,
    };
  }

  /**
   * 积分流水统计：总条数 + 管理员调整条数 + 今日变动条数。
   *
   * 「今日」按服务端自然日 00:00 起算，必须在数据库里过滤 —— 前端分页后只有一页，
   * 本地数今日条数只会数到「已加载页里属于今天的那些」。
   *
   * 两路并发查询已并行执行，墙钟时间等于较慢者。
   * `groupBy` 结果已包含全部 source 分组，totalRecords 与 adminAdjustCount 直接从
   * 分组结果累加 / 提取，无需额外查询。todayChangeCount 需要独立的日期窗口 count。
   */
  private async countPointsLogsStats(
    where: Prisma.StoreMembershipPointsLogWhereInput,
  ): Promise<PulseAdminMemberPointsLogsStatsDto> {
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);

    const [grouped, todayChangeCount] = await Promise.all([
      this.prisma.storeMembershipPointsLog.groupBy({
        by: ['source'],
        where,
        _count: { _all: true },
      }),
      this.prisma.storeMembershipPointsLog.count({
        where: { ...where, createdAt: { gte: startOfToday } },
      }),
    ]);

    let totalRecords = 0;
    let adminAdjustCount = 0;
    for (const row of grouped) {
      totalRecords += row._count._all;
      // 管理员调整条数已包含在分组结果里，不再单独 count 一次。
      if (row.source === 'admin_adjust') {
        adminAdjustCount = row._count._all;
      }
    }

    return { totalRecords, adminAdjustCount, todayChangeCount };
  }

  /** 按 source 分组计数：一次查询拿到概览卡需要的四个指标。 */
  private async countBeanLogsStats(
    where: Prisma.StorePartnerBeanLogWhereInput,
  ): Promise<PulseAdminMemberBeanLogsStatsDto> {
    const grouped = await this.prisma.storePartnerBeanLog.groupBy({
      by: ['source'],
      where,
      _count: { _all: true },
    });

    let totalRecords = 0;
    let adminAdjustCount = 0;
    let withdrawCount = 0;
    let promoRewardCount = 0;

    for (const row of grouped) {
      const count = row._count._all;
      totalRecords += count;

      if (row.source === 'admin_adjust') {
        adminAdjustCount = count;
      } else if (row.source === 'withdrawal') {
        withdrawCount = count;
      } else if (row.source === 'promo_reward') {
        promoRewardCount = count;
      }
    }

    return { totalRecords, adminAdjustCount, withdrawCount, promoRewardCount };
  }

  private async listAdminLogs<
    TLogRecord extends { id: number; createdAt: Date },
    TStats,
  >(
    user: AuthenticatedUser,
    query: GetPulseAdminMemberLogsQueryDto,
    fetchLogs: (
      storeIds: number[],
      cursorPagination: ReturnType<
        typeof resolveAdminMemberLogsCursorPagination
      >,
    ) => Promise<TLogRecord[]>,
    fetchStats?: (storeIds: number[]) => Promise<TStats>,
  ): Promise<{
    items: TLogRecord[];
    hasMore: boolean;
    nextCursor: string | null;
    stats?: TStats;
  }> {
    const storeIds = await this.accessService.resolveAdminMemberStoreIds(user);
    const cursorPagination = resolveAdminMemberLogsCursorPagination(query);
    // 列表与统计互不依赖：并行发起，概览卡不用等列表切片完成。
    // 统计结果在 30s 内复用（同一筛选条件下翻页时统计不变），避免每次分页都重跑 groupBy。
    //
    // cacheKey 只取影响统计结果的字段（tab / keyword / storeId），
    // 排除 cursor / limit：翻页时这两项变化但统计数字不变，
    // 把它们放进 key 会让每次翻页都 miss 并重跑 groupBy 聚合。
    const [logs, stats] = await Promise.all([
      fetchLogs(storeIds, cursorPagination),
      fetchStats
        ? this.loadStatsWithCache(this.buildStatsCacheKey(user.id, query), () =>
            fetchStats(storeIds),
          )
        : Promise.resolve(undefined),
    ]);
    const hasMore =
      cursorPagination.limit !== undefined &&
      logs.length > cursorPagination.limit;
    const visibleLogs = hasMore ? logs.slice(0, cursorPagination.limit) : logs;

    return {
      items: visibleLogs,
      hasMore,
      nextCursor: hasMore
        ? encodeAdminMemberLogsCursor(visibleLogs.at(-1) ?? null)
        : null,
      ...(stats !== undefined ? { stats } : {}),
    };
  }

  /**
   * 统计缓存 key：只包含影响统计结果的字段，排除 cursor / limit。
   *
   * 翻页时 cursor 和 limit 会变化，但统计数字（总量 / 管理员调整条数等）不变。
   * 如果把 cursor / limit 放进 key，每次翻页都会 miss 并重跑 groupBy 聚合。
   */
  private buildStatsCacheKey(
    userId: number,
    query: GetPulseAdminMemberLogsQueryDto,
  ): string {
    return [
      `user:${userId}`,
      `pointsTab:${query.pointsTab ?? 'all'}`,
      `beanTab:${query.beanTab ?? 'all'}`,
      `storeId:${query.storeId ?? 'all'}`,
      `keyword:${(query.keyword ?? '').trim().toLowerCase()}`,
    ].join(':');
  }

  /**
   * 带进程内 TTL 缓存的统计加载。
   *
   * 游标分页下每翻一页都会重新请求接口，统计数字在同一筛选条件下不变。
   * 30s TTL 缓存避免翻页时重复执行 groupBy 聚合。
   */
  private async loadStatsWithCache<T>(
    cacheKey: string,
    loader: () => Promise<T>,
  ): Promise<T> {
    const redisKey = `pulse:membership:logs-stats:${cacheKey}`;
    const cached = await this.redisService.getJson<T>(redisKey);
    if (cached !== null) {
      return cached;
    }

    const value = await loader();
    await this.redisService.setJson(
      redisKey,
      value,
      LOGS_STATS_CACHE_TTL_SECONDS,
    );
    return value;
  }
}
