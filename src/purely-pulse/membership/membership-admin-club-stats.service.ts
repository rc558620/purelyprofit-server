import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { normalizeMemberLevels } from '../../purely-club/member/member-levels/club-member-levels.shared';
import type { AuthenticatedUser } from '../../purely-profit/auth/strategies/jwt.strategy';
import { cloneDefaultMarketingMemberLevelSettings } from '../../purely-profit/marketing/marketing.utils';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import type {
  PulseAdminMemberClubLevelBreakdownDto,
  PulseAdminMemberClubStatsDto,
} from './dto/pulse-membership-admin-club-stats.response.dto';
import { PulseMembershipAccessService } from './membership-access.service';
import { formatAdminMemberFenDisplay } from './membership-admin-money.utils';
import {
  buildMembershipStatsDateRanges,
  loadClubMemberLevelRollup,
  loadRechargePeriodSums,
  type ClubMemberLevelRollupRow,
} from './membership-admin-stats.query';

/**
 * C 端当前等级到运营统计等级桶的映射。
 *
 * 统计口径与 C 端展示等级一致：regular 为未充值普通会员（展示为「免费会员」），
 * gold / platinum / diamond 分别对应黄金 / 铂金 / 钻石会员。
 */
const CLUB_LEVEL_TO_BREAKDOWN_KEY: Record<
  string,
  keyof PulseAdminMemberClubLevelBreakdownDto
> = {
  regular: 'free',
  gold: 'gold',
  platinum: 'platinum',
  diamond: 'diamond',
};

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

interface ClubLevelRollupSummary {
  levelBreakdown: PulseAdminMemberClubLevelBreakdownDto;
  totalMemberCount: number;
  pendingBalanceFen: number;
}

/** 把按 C 端等级分组的汇总行收敛成等级分布 + 会员总数 + 在途余额。 */
const aggregateClubLevelRollup = (
  rows: readonly ClubMemberLevelRollupRow[],
): ClubLevelRollupSummary => {
  const levelBreakdown: PulseAdminMemberClubLevelBreakdownDto = {
    free: 0,
    gold: 0,
    platinum: 0,
    diamond: 0,
  };
  let totalMemberCount = 0;
  let pendingBalanceFen = 0;

  for (const row of rows) {
    totalMemberCount += row.count;
    pendingBalanceFen += row.balanceFen;

    const bucket = CLUB_LEVEL_TO_BREAKDOWN_KEY[row.level];
    if (bucket) {
      levelBreakdown[bucket] = row.count;
    }
  }

  return { levelBreakdown, totalMemberCount, pendingBalanceFen };
};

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
   * 数据源：marketing_customers + marketing_recharges + marketing_member_level_settings
   * 等级分布：按 C 端当前等级口径（累计充值 vs 生效等级门槛）统计，见 loadClubMemberLevelRollup。
   *
   * 查询次数：门店 1 + 会员聚合 1 + 充值周期聚合 1 + 等级配置 1 = 4，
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
    const fallbackLevels = cloneDefaultMarketingMemberLevelSettings().levels;

    // 等级配置与充值周期聚合并行取回；会员数与余额按 C 端当前等级口径
    // （累计充值 vs 生效等级门槛）分桶，与 C 端展示等级同源。
    const [levelSettingRecord, rechargeSums] = await Promise.all([
      this.prisma.marketingMemberLevelSetting.findUnique({
        where: { storeId },
        select: { levels: true },
      }),
      loadRechargePeriodSums(this.prisma, storeId, ranges),
    ]);
    const levelSettings = normalizeMemberLevels(
      levelSettingRecord,
      fallbackLevels,
    );
    const levelRollup = await loadClubMemberLevelRollup(
      this.prisma,
      storeId,
      levelSettings,
    );
    const { levelBreakdown, totalMemberCount, pendingBalanceFen } =
      aggregateClubLevelRollup(levelRollup);

    return {
      pendingBalanceFen,
      pendingBalanceDisplay: formatAdminMemberFenDisplay(pendingBalanceFen),
      totalRechargeFen: rechargeSums.totalFen,
      totalRechargeDisplay: formatAdminMemberFenDisplay(rechargeSums.totalFen),
      totalMemberCount,
      rechargeCount: rechargeSums.totalCount,
      todayRechargeFen: rechargeSums.todayFen,
      todayRechargeDisplay: formatAdminMemberFenDisplay(rechargeSums.todayFen),
      monthRechargeFen: rechargeSums.monthFen,
      monthRechargeDisplay: formatAdminMemberFenDisplay(rechargeSums.monthFen),
      quarterRechargeFen: rechargeSums.quarterFen,
      quarterRechargeDisplay: formatAdminMemberFenDisplay(
        rechargeSums.quarterFen,
      ),
      yearRechargeFen: rechargeSums.yearFen,
      yearRechargeDisplay: formatAdminMemberFenDisplay(rechargeSums.yearFen),
      lastYearRechargeFen: rechargeSums.lastYearFen,
      lastYearRechargeDisplay: formatAdminMemberFenDisplay(
        rechargeSums.lastYearFen,
      ),
      levelBreakdown,
    };
  }
}
