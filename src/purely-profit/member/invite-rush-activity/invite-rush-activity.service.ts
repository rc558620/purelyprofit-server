import { ForbiddenException, Injectable } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import {
  INVITE_RUSH_DEFAULT_LIMIT,
  INVITE_RUSH_END_AT_EXCLUSIVE_MS,
  INVITE_RUSH_END_AT_MS,
  INVITE_RUSH_MOCK_TOP3_ENABLED,
  INVITE_RUSH_START_AT_MS,
  INVITE_RUSH_TIMEZONE,
} from './invite-rush-activity.constants';
import { buildInviteRushLeaderboard } from './invite-rush-activity.domain';
import type { QueryInviteRushRankingDto } from './dto/invite-rush-activity-query.dto';
import type { InviteRushRankingResponseDto } from './dto/invite-rush-activity-response.dto';

@Injectable()
export class InviteRushActivityService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * 获取邀请冲榜争霸赛排行榜与我的成绩。
   *
   * 统计口径（与平台推广中心「已充值推广成交」共用同一权威事实表）：
   * - 参赛主体为发起邀请的门店（StoreMembershipPromoRecord.storeId）
   * - 仅统计 hasCharged=true 且 chargedAt 落在活动时间窗 [start, endExclusive) 内的成交记录
   * - 汇总 chargedAmount（单位：分，首笔有效充值金额），按门店汇总后降序排名
   * - 榜单只下发服务端脱敏后的 displayName 与汇总金额，不下发被邀请人姓名、手机号
   */
  async getRanking(
    user: AuthenticatedUser,
    query: QueryInviteRushRankingDto,
  ): Promise<InviteRushRankingResponseDto> {
    const currentStoreId = this.resolveCurrentStoreIdOrThrow(user);
    const limit = query.limit ?? INVITE_RUSH_DEFAULT_LIMIT;

    const rawGroups = await this.prisma.storeMembershipPromoRecord.groupBy({
      by: ['storeId'],
      where: {
        hasCharged: true,
        chargedAt: {
          gte: new Date(INVITE_RUSH_START_AT_MS),
          lt: new Date(INVITE_RUSH_END_AT_EXCLUSIVE_MS),
        },
        chargedAmount: { gt: 0 },
      },
      _sum: { chargedAmount: true },
    });

    const groups = rawGroups.map((group) => ({
      storeId: group.storeId,
      rechargeAmountFen: group._sum.chargedAmount ?? 0,
    }));

    // 合并我的门店 ID 一次性查名称与联系人，避免额外单次查询与 N+1；同时过滤已软删门店
    const candidateIds = Array.from(
      new Set([...groups.map((group) => group.storeId), currentStoreId]),
    );
    const stores = await this.prisma.store.findMany({
      where: { id: { in: candidateIds }, deletedAt: null },
      select: { id: true, name: true, contactName: true },
    });

    const leaderboard = buildInviteRushLeaderboard({
      groups,
      stores,
      currentStoreId,
      limit,
      mockTop3Enabled: INVITE_RUSH_MOCK_TOP3_ENABLED,
    });

    return {
      period: {
        startAt: INVITE_RUSH_START_AT_MS,
        endAt: INVITE_RUSH_END_AT_MS,
        timezone: INVITE_RUSH_TIMEZONE,
      },
      entries: leaderboard.entries,
      myStats: leaderboard.myStats,
    };
  }

  /** 解析当前登录账号所属门店（支持主账号与门店成员/子账号，不强制要求会员中心 owner 权限）。 */
  private resolveCurrentStoreIdOrThrow(user: AuthenticatedUser): number {
    const storeId = user.currentMembership?.storeId;
    if (!storeId || storeId <= 0) {
      throw new ForbiddenException(
        '当前账号未绑定有效门店，暂无法查看活动排名',
      );
    }
    return storeId;
  }
}
