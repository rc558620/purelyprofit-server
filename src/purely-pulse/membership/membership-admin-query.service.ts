import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import type { AuthenticatedUser } from '../../purely-profit/auth/strategies/jwt.strategy';
import { buildCacheRefreshTaskKey } from '../../redis/keys';
import { RefreshableCacheService } from '../../redis/refreshable-cache.service';
import {
  buildPulseMembershipAdminMemberListVersionKey,
  buildPulseMembershipAdminMemberPageCacheKey,
  buildPulseMembershipAdminMemberStatsCacheKey,
} from '../pulse.cache-keys';
import type { GetPulseAdminMemberLogsQueryDto } from './dto/pulse-membership-admin-logs.request.dto';
import type {
  PulseAdminMemberBeanLogsResponseDto,
  PulseAdminMemberPointsLogsResponseDto,
} from './dto/pulse-membership-admin-logs.response.dto';
import type { GetPulseAdminMembersQueryDto } from './dto/pulse-membership-admin-members.query.request.dto';
import type { PulseAdminEmployeeCandidateDto } from './dto/pulse-membership-admin-employee.response.dto';
import type { PulseMemberDetailDto } from './dto/pulse-membership-admin-member-detail.response.dto';
import type { PulseAdminMembersResponseDto } from './dto/pulse-membership-admin-members.response.dto';
import type { PulseAdminMemberClubStatsDto } from './dto/pulse-membership-admin-club-stats.response.dto';
import type { PulseAdminMemberSalesStatsDto } from './dto/pulse-membership-admin-sales-stats.response.dto';
import { PulseMembershipAccessService } from './membership-access.service';
import { PulseMembershipAdminClubStatsService } from './membership-admin-club-stats.service';
import { PulseMembershipAdminLogsQueryService } from './membership-admin-logs-query.service';
import { PulseMembershipAdminMemberReadService } from './membership-admin-member-read.service';
import { buildEmptyAdminMemberListResponse } from './membership-admin-query.helper';
import { PulseMembershipAdminSalesStatsService } from './membership-admin-sales-stats.service';
import { PulseMembershipAdminSubAccountReadService } from './membership-admin-sub-account-read.service';
import {
  loadAdminMemberListStats,
  loadAdminMemberPage,
} from './membership-admin-member-page.query';
import type { PulseAdminMemberPageFilters } from './membership-admin-member-page.types';
import {
  toAdminMemberOrderSummary,
  toAdminMemberPartnerRecord,
  toAdminMemberProfileRecord,
  toAdminMemberStoreRecord,
} from './membership-admin-member-page.mapper';
import { buildPulseAdminMemberListItem } from './membership-admin-member.builder';
import { StoreMembershipLockedPriceService } from '../../purely-profit/member/platform-membership/store-membership-locked-price.service';
import {
  PULSE_ADMIN_MEMBER_LIST_DEFAULT_PAGE_SIZE,
  PULSE_ADMIN_MEMBER_LIST_MAX_PAGE,
  PULSE_ADMIN_MEMBER_LIST_MAX_PAGE_SIZE,
} from './dto/pulse-membership-admin-members.constants';

/** 会员管理列表缓存 TTL / 提前刷新窗口（秒 / 毫秒） */
const PULSE_ADMIN_MEMBER_LIST_CACHE_TTL_SECONDS = 20;
const PULSE_ADMIN_MEMBER_LIST_REFRESH_AFTER_MS = 8_000;

/** 单页缓存载荷：当前页列表行 + 筛选后的总条数（统计单独缓存）。 */
type PulseAdminMemberPageResult = {
  items: PulseAdminMembersResponseDto['items'];
  total: number;
};

@Injectable()
export class PulseMembershipAdminQueryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly refreshableCache: RefreshableCacheService,
    private readonly accessService: PulseMembershipAccessService,
    private readonly memberReadService: PulseMembershipAdminMemberReadService,
    private readonly subAccountReadService: PulseMembershipAdminSubAccountReadService,
    private readonly logsQueryService: PulseMembershipAdminLogsQueryService,
    private readonly clubStatsService: PulseMembershipAdminClubStatsService,
    private readonly salesStatsService: PulseMembershipAdminSalesStatsService,
    private readonly lockedPriceService: StoreMembershipLockedPriceService,
  ) {}

  async listAdminPointsLogs(
    user: AuthenticatedUser,
    query: GetPulseAdminMemberLogsQueryDto,
  ): Promise<PulseAdminMemberPointsLogsResponseDto> {
    return this.logsQueryService.listAdminPointsLogs(user, query);
  }

  async listAdminBeanLogs(
    user: AuthenticatedUser,
    query: GetPulseAdminMemberLogsQueryDto,
  ): Promise<PulseAdminMemberBeanLogsResponseDto> {
    return this.logsQueryService.listAdminBeanLogs(user, query);
  }

  async listAdminMembers(
    user: AuthenticatedUser,
    query: GetPulseAdminMembersQueryDto,
  ): Promise<PulseAdminMembersResponseDto> {
    const page = Math.min(
      Math.max(1, query.page ?? 1),
      PULSE_ADMIN_MEMBER_LIST_MAX_PAGE,
    );
    const pageSize = Math.min(
      query.pageSize ?? PULSE_ADMIN_MEMBER_LIST_DEFAULT_PAGE_SIZE,
      PULSE_ADMIN_MEMBER_LIST_MAX_PAGE_SIZE,
    );

    // 开发者且无清单收窄时不需要枚举门店：直接把「全平台 + 排除测试门店」
    // 交给 SQL，省掉一次全表门店 id 查询（这正是原实现的主要扫描来源）。
    const narrowed =
      query.pendingSubAccountBackfill === true ||
      query.renewalPriceAdjusted === true;
    const canQueryWholePlatform =
      this.accessService.isDeveloper(user) && !narrowed;

    // 「待补录子账号加价」「已调续费价」是门店维度的清单筛选，先收窄门店集合，
    // 再交给库内分页（不再把全量门店拉回内存求交集）。
    let storeIds: number[] | null = null;
    if (!canQueryWholePlatform) {
      const visibleStoreIds =
        await this.accessService.resolveAdminMemberStoreIds(user);
      storeIds = await this.applyStoreIdFilters(visibleStoreIds, query);
      if (storeIds.length === 0) {
        return buildEmptyAdminMemberListResponse(page, pageSize);
      }
    }

    const cacheQuery = {
      scope: this.resolveAdminMemberScope(user, storeIds ?? []),
      status: query.status,
      level: query.level,
      partner: query.partner,
      expiry: query.expiry,
      keyword: query.keyword,
      pendingSubAccountBackfill: query.pendingSubAccountBackfill,
      renewalPriceAdjusted: query.renewalPriceAdjusted,
      sortBy: query.sortBy,
      sortOrder: query.sortOrder,
    };
    const filters: PulseAdminMemberPageFilters = {
      storeIds,
      excludedOwnerEmails: this.accessService.listAdminStoreExcludedEmails(),
      keyword: query.keyword,
      status: query.status,
      level: query.level,
      expiry: query.expiry,
      partner: query.partner,
      sortBy: query.sortBy,
      sortOrder: query.sortOrder,
    };

    const pageCacheKey = buildPulseMembershipAdminMemberPageCacheKey(
      cacheQuery,
      { page, pageSize },
    );
    const statsCacheKey =
      buildPulseMembershipAdminMemberStatsCacheKey(cacheQuery);

    // 分页结果与统计各自短 TTL 缓存，写路径只 INCR 版本号：
    // 不再缓存「过滤 + 排序后的全量快照」，也不再随筛选组合爆炸式存整表。
    const [pageResult, stats] = await Promise.all([
      this.refreshableCache.getOrLoadRefreshableJson<PulseAdminMemberPageResult>(
        {
          cacheKey: pageCacheKey,
          taskKey: buildCacheRefreshTaskKey(pageCacheKey),
          versionKey: buildPulseMembershipAdminMemberListVersionKey(),
          ttlSeconds: PULSE_ADMIN_MEMBER_LIST_CACHE_TTL_SECONDS,
          refreshAfterMs: PULSE_ADMIN_MEMBER_LIST_REFRESH_AFTER_MS,
          loadValue: () =>
            this.buildAdminMemberPage(filters, { page, pageSize }),
        },
      ),
      this.refreshableCache.getOrLoadRefreshableJson<
        PulseAdminMembersResponseDto['stats']
      >({
        cacheKey: statsCacheKey,
        taskKey: buildCacheRefreshTaskKey(statsCacheKey),
        versionKey: buildPulseMembershipAdminMemberListVersionKey(),
        ttlSeconds: PULSE_ADMIN_MEMBER_LIST_CACHE_TTL_SECONDS,
        refreshAfterMs: PULSE_ADMIN_MEMBER_LIST_REFRESH_AFTER_MS,
        loadValue: () => loadAdminMemberListStats(this.prisma, filters),
      }),
    ]);

    return {
      items: pageResult.items,
      total: pageResult.total,
      page,
      pageSize,
      hasMore: page * pageSize < pageResult.total,
      stats,
    };
  }

  /** 清单筛选（子账号加价补录 / 已调续费价）逐级收窄门店集合。 */
  private async applyStoreIdFilters(
    storeIds: number[],
    query: GetPulseAdminMembersQueryDto,
  ): Promise<number[]> {
    let effectiveStoreIds = storeIds;

    if (query.pendingSubAccountBackfill === true) {
      effectiveStoreIds =
        await this.lockedPriceService.listStoresPendingSubAccountBackfill(
          effectiveStoreIds,
        );
    }

    if (query.renewalPriceAdjusted === true) {
      effectiveStoreIds =
        await this.lockedPriceService.listStoresEverRenewalPriceAdjusted(
          effectiveStoreIds,
        );
    }

    return effectiveStoreIds;
  }

  /** 库内分页取数 + 行 → DTO 装配（缓存未命中时执行）。 */
  private async buildAdminMemberPage(
    filters: PulseAdminMemberPageFilters,
    pagination: { page: number; pageSize: number },
  ): Promise<PulseAdminMemberPageResult> {
    const { rows, total } = await loadAdminMemberPage(
      this.prisma,
      filters,
      pagination,
    );
    if (rows.length === 0) {
      return { items: [], total };
    }

    return {
      items: rows.map((row) =>
        buildPulseAdminMemberListItem({
          store: toAdminMemberStoreRecord(row),
          profile: toAdminMemberProfileRecord(row),
          orderSummary: toAdminMemberOrderSummary(row),
          partner: toAdminMemberPartnerRecord(row),
          banReason: row.banReason,
          // EXISTS 子查询直接在分页 SQL 里产出，不再额外查库
          renewalPriceAdjusted: row.renewalPriceAdjusted,
        }),
      ),
      total,
    };
  }

  /** 缓存作用域：开发者看全局，普通用户只看当前门店集合。 */
  private resolveAdminMemberScope(
    user: AuthenticatedUser,
    storeIds: number[],
  ): string {
    if (this.accessService.isDeveloper(user)) {
      return 'dev';
    }

    return storeIds.length > 0 ? `store:${storeIds.join(',')}` : 'store:none';
  }

  async getAdminMemberDetail(
    user: AuthenticatedUser,
    memberId: number,
  ): Promise<PulseMemberDetailDto> {
    const canAccess = await this.accessService.canAccessAdminMember(
      user,
      memberId,
    );
    if (!canAccess) {
      throw new NotFoundException('会员不存在');
    }

    return this.memberReadService.buildAdminMemberDetail(memberId);
  }

  async getAdminMemberClubStats(
    user: AuthenticatedUser,
    memberId: number,
  ): Promise<PulseAdminMemberClubStatsDto> {
    return this.clubStatsService.getAdminMemberClubStats(user, memberId);
  }

  async listAdminMemberEmployeeCandidates(
    user: AuthenticatedUser,
    memberId: number,
  ): Promise<PulseAdminEmployeeCandidateDto[]> {
    // 先确认 store 是否存在
    const store = await this.prisma.store.findUnique({
      where: { id: memberId },
      select: { id: true },
    });
    if (!store) {
      throw new NotFoundException('会员不存在');
    }

    // 再确认当前用户是否有权限访问
    const canAccess = await this.accessService.canAccessAdminMember(
      user,
      memberId,
    );
    if (!canAccess) {
      throw new ForbiddenException('暂无权限查看员工候选列表');
    }

    return this.subAccountReadService.listAdminMemberEmployeeCandidates(
      memberId,
    );
  }

  async getAdminMemberSalesStats(
    user: AuthenticatedUser,
    memberId: number,
  ): Promise<PulseAdminMemberSalesStatsDto> {
    return this.salesStatsService.getAdminMemberSalesStats(user, memberId);
  }
}
