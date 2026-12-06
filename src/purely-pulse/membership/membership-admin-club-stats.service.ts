import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { AuthenticatedUser } from '../../purely-profit/auth/strategies/jwt.strategy';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import type {
  PulseAdminMemberClubLevelBreakdownDto,
  PulseAdminMemberClubStatsDto,
} from './dto/pulse-membership-admin-club-stats.response.dto';
import { PulseMembershipAccessService } from './membership-access.service';
import {
  buildMembershipStatsDateRanges,
  loadCustomerTierRollup,
  loadRechargePeriodSums,
} from './membership-admin-stats.query';

/** 会员主表 tier 到 club 等级枚举的映射（silver 已废弃，不入库）。 */
const TIER_TO_CLUB_LEVEL = {
  regular: 'free',
  gold: 'platinum',
  diamond: 'diamond',
} as const;

/**
 * 会员运营统计 Redis 缓存 TTL（秒）。
 *
 * 会员详情页打开时前端并行请求 detail + club-stats + sales-stats，
 * 用户反复打开同一会员详情时这些重聚合查询会重复执行。
 * 加 15s TTL 后，同一门店的运营统计在窗口内只走一次 DB。
 * 写路径（充值 / 调级 / 封禁）后最多延迟 15s 生效，可接受。
 *
 * 原先进程内 Map 缓存无法跨实例共享，多副本部署时每个副本各跑一遍聚合。
 */
const CLUB_STATS_CACHE_TTL_SECONDS = 15;

@Injectable()
export class PulseMembershipAdminClubStatsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly accessService: PulseMembershipAccessService,
    private readonly redisService: RedisService,
  ) {}

  /**
   * 获取指定商家在 purelyClub C 端的会员运营统计。
   *
   * 数据源：marketing_customers + marketing_recharges
   * 等级映射：regular→free / gold→platinum / diamond→diamond
   *
   * 查询次数：门店 1 + 会员聚合 1 + 充值周期聚合 1 = 3，
   * 充值 6 个周期由同一条 SQL 的 `SUM(...) FILTER` 一次产出。
   */
  async getAdminMemberClubStats(
    user: AuthenticatedUser,
    memberId: number,
  ): Promise<PulseAdminMemberClubStatsDto> {
    // 需求明确要求区分 404（不存在）和 403（无权限）：
    // 先确认门店存在，同时取回 owner 邮箱供权限判断复用，避免重复查同一门店。
    const store = await this.prisma.store.findUnique({
      where: { id: memberId },
      select: { id: true, owner: { select: { email: true } } },
    });
    if (!store) {
      throw new NotFoundException('会员不存在');
    }

    const canAccess = await this.accessService.canAccessAdminMember(
      user,
      memberId,
      { ownerEmail: store.owner.email },
    );
    if (!canAccess) {
      throw new ForbiddenException('暂无权限查看会员运营数据');
    }

    const storeId = memberId;

    // Redis TTL 缓存：同一门店的运营统计在 15s 内复用，
    // 避免用户反复打开会员详情时重跑 groupBy + FILTER 聚合。
    const redisKey = `pulse:membership:club-stats:store:${storeId}`;
    const cached =
      await this.redisService.getJson<PulseAdminMemberClubStatsDto>(redisKey);
    if (cached) {
      return cached;
    }

    const value = await this.loadClubStats(storeId);
    await this.redisService.setJson(
      redisKey,
      value,
      CLUB_STATS_CACHE_TTL_SECONDS,
    );
    return value;
  }

  private async loadClubStats(
    storeId: number,
  ): Promise<PulseAdminMemberClubStatsDto> {
    const ranges = buildMembershipStatsDateRanges();

    // deletedAt: null —— 已软删除的客户不计入会员数与待消费余额，
    // 与商家端会员列表口径（marketing.domain.ts）保持一致，也与会员列表
    // 「按会员数量」排序同源（membership-admin-member-sort.ts）
    const [tierRollup, rechargeSums] = await Promise.all([
      loadCustomerTierRollup(this.prisma, storeId),
      loadRechargePeriodSums(this.prisma, storeId, ranges),
    ]);

    const levelBreakdown: PulseAdminMemberClubLevelBreakdownDto = {
      free: 0,
      gold: 0,
      platinum: 0,
      diamond: 0,
    };
    let totalMemberCount = 0;
    let pendingBalanceFen = 0;
    for (const row of tierRollup) {
      totalMemberCount += row.count;
      pendingBalanceFen += row.balanceFen;

      const clubLevel =
        TIER_TO_CLUB_LEVEL[row.tier as keyof typeof TIER_TO_CLUB_LEVEL];
      if (clubLevel) {
        levelBreakdown[clubLevel] = row.count;
      }
    }

    return {
      pendingBalanceFen,
      totalRechargeFen: rechargeSums.totalFen,
      totalMemberCount,
      rechargeCount: rechargeSums.totalCount,
      todayRechargeFen: rechargeSums.todayFen,
      monthRechargeFen: rechargeSums.monthFen,
      quarterRechargeFen: rechargeSums.quarterFen,
      yearRechargeFen: rechargeSums.yearFen,
      lastYearRechargeFen: rechargeSums.lastYearFen,
      levelBreakdown,
    };
  }
}
