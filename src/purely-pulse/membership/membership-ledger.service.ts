import { Injectable, NotFoundException } from '@nestjs/common';
import { PartnerWithdrawalStatus } from '@prisma/client';
import {
  buildBeanOverview,
  buildPointsOverviewFromTotals,
} from '../../purely-profit/member/platform-membership/platform-membership.domain';
import type { AuthenticatedUser } from '../../purely-profit/auth/strategies/jwt.strategy';
import type {
  PlatformMembershipBeanLogsResponseDto,
  PlatformMembershipPointsLogsResponseDto,
} from '../../purely-profit/member/platform-membership/dto/platform-membership-response.dto';
import { PlatformMembershipService } from '../../purely-profit/member/platform-membership/platform-membership.service';
import { buildMembershipCapabilities } from '../../purely-profit/member/platform-membership/platform-membership-access.shared';
import {
  ensureMembershipPlanDurationsFresh,
  resolveMembershipLevel,
} from '../../purely-profit/member/platform-membership/membership-expiry.utils';
import type { PlatformMembershipPlanId } from '../../purely-profit/member/platform-membership/dto/platform-membership-query.dto';
import { PrismaService } from '../../prisma/prisma.service';
import { PulseStoreContextService } from '../pulse-store-context.service';
import { PulseMembershipAccessService } from './membership-access.service';
import type {
  PulseDeveloperBeanLogRecord,
  PulseDeveloperBeanPartnerRecord,
  PulseDeveloperPointsLogRecord,
} from './membership.types';
import type { GetPulseMembershipLedgerQueryDto } from './dto/pulse-membership-ledger.query.dto';
import {
  encodeLedgerCursor,
  resolveLedgerPagination,
  type LedgerPagination,
} from './pulse-membership-ledger.cursor';

@Injectable()
export class PulseMembershipLedgerService {
  constructor(
    private readonly platformMembershipService: PlatformMembershipService,
    private readonly prisma: PrismaService,
    private readonly pulseStoreContextService: PulseStoreContextService,
    private readonly accessService: PulseMembershipAccessService,
  ) {}

  async listPointsLogs(
    user: AuthenticatedUser,
    query?: GetPulseMembershipLedgerQueryDto,
  ): Promise<PlatformMembershipPointsLogsResponseDto> {
    const resolvedStore =
      await this.pulseStoreContextService.resolveTargetStore(user);
    if (resolvedStore.store) {
      return this.platformMembershipService.listPointsLogsByStoreId(
        resolvedStore.store.id,
      );
    }

    if (this.accessService.isDeveloper(user)) {
      return this.listDeveloperPointsLogs(resolveLedgerPagination(query));
    }

    throw new NotFoundException('当前未选中目标商家门店，暂无法查看积分明细');
  }

  async listBeanLogs(
    user: AuthenticatedUser,
    query?: GetPulseMembershipLedgerQueryDto,
  ): Promise<PlatformMembershipBeanLogsResponseDto> {
    const resolvedStore =
      await this.pulseStoreContextService.resolveTargetStore(user);
    if (resolvedStore.store) {
      return this.platformMembershipService.listBeanLogsByStoreId(
        resolvedStore.store.id,
      );
    }

    if (this.accessService.isDeveloper(user)) {
      return this.listDeveloperBeanLogs(resolveLedgerPagination(query));
    }

    throw new NotFoundException('当前未选中目标商家门店，暂无法查看纯利豆明细');
  }

  private async listDeveloperPointsLogs(
    pagination: LedgerPagination,
  ): Promise<PlatformMembershipPointsLogsResponseDto> {
    await ensureMembershipPlanDurationsFresh(this.prisma);
    const adminWhere = this.accessService.buildAdminStoreExclusionWhere();
    const now = Date.now();

    const [profileTotals, activeProfile, changeTotals, logRows] =
      await Promise.all([
        this.prisma.storeMembershipProfile.aggregate({
          where: { store: adminWhere },
          _sum: { totalPoints: true, availablePoints: true },
        }),
        // 与 resolveMembershipLevel 同口径：覆盖AGES会员（730 天） / 历史 AGES / 推导到期，
        // 不能只按 expiresAt 实列判断，否则未显式写入 expiresAt 的AGES会员会被误报为「无活跃会员」
        this.prisma.storeMembershipProfile.findMany({
          where: { store: adminWhere },
          select: {
            id: true,
            currentPlanId: true,
            startsAt: true,
            expiresAt: true,
          },
        }),
        // 累计获得 / 消耗按 changeType 一次分组求和，替代两条全历史 aggregate
        this.prisma.storeMembershipPointsLog.groupBy({
          by: ['changeType'],
          where: { store: adminWhere },
          _sum: { changeAmount: true },
        }),
        this.prisma.storeMembershipPointsLog.findMany({
          where: {
            store: adminWhere,
            ...buildLedgerCursorCondition(pagination),
          },
          select: {
            id: true,
            source: true,
            changeType: true,
            changeAmount: true,
            description: true,
            expireAt: true,
            createdAt: true,
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: pagination.limit + 1,
        }),
      ]);

    const page = sliceLedgerRows(logRows, pagination.limit);
    const availablePoints = profileTotals._sum.availablePoints ?? 0;
    const { earnedPoints, spentPoints } = sumPointsChanges(changeTotals);
    const hasActiveMembership = activeProfile.some(
      (profile) =>
        resolveMembershipLevel(
          {
            currentPlanId:
              profile.currentPlanId as PlatformMembershipPlanId | null,
            startsAt: profile.startsAt,
            expiresAt: profile.expiresAt,
          },
          now,
        ) !== 'free',
    );

    return {
      memberInfo: {
        isActive: hasActiveMembership,
        // 开发者聚合视图不是真实门店档案，谈不上「曾开通后到期」
        isExpired: false,
        planId: null,
        expiredAt: null,
        inviteCode: 'PULSE',
        totalPoints: profileTotals._sum.totalPoints ?? 0,
        availablePoints,
        // 开发者聚合视图无生效套餐，按免费档下发能力矩阵
        capabilities: buildMembershipCapabilities('free'),
      },
      // 累计获得 / 消耗走聚合，不再为了两个数字拉全量流水。
      overview: buildPointsOverviewFromTotals(
        availablePoints,
        earnedPoints,
        spentPoints,
      ),
      items: page.rows.map((log) => this.mapDeveloperPointsLog(log)),
      hasMore: page.hasMore,
      nextCursor: page.nextCursor,
    };
  }

  private mapDeveloperPointsLog(
    log: PulseDeveloperPointsLogRecord,
  ): PlatformMembershipPointsLogsResponseDto['items'][number] {
    const type: PlatformMembershipPointsLogsResponseDto['items'][number]['type'] =
      log.source === 'expire'
        ? 'expire'
        : log.changeType === 'increase'
          ? 'earn'
          : 'spend';

    const signedAmount =
      log.changeType === 'decrease' ? -log.changeAmount : log.changeAmount;

    return {
      id: `pts-${log.id}`,
      amount: signedAmount,
      type,
      source: log.source,
      description: log.description,
      createdAt: log.createdAt.getTime(),
      expireAt: log.expireAt ? log.expireAt.getTime() : undefined,
    };
  }

  private async listDeveloperBeanLogs(
    pagination: LedgerPagination,
  ): Promise<PlatformMembershipBeanLogsResponseDto> {
    const adminStoreWhere = this.accessService.buildAdminStoreExclusionWhere();
    const [partnerTotals, logRows, pendingAgg] = await Promise.all([
      // 开发者跨商家聚合视图没有单一归属合伙人，余额与累计值必须对全部合伙人求和。
      // 取 partners[0] 会把整页汇总串到某一个商家的档案上；这里直接聚合，不再拉行。
      this.prisma.storePartner.aggregate({
        where: {
          deletedAt: null,
          status: 'approved',
          store: adminStoreWhere,
        },
        _sum: {
          beanBalance: true,
          totalEarnedBeans: true,
          totalWithdrawnBeans: true,
        },
      }),
      this.prisma.storePartnerBeanLog.findMany({
        where: {
          store: adminStoreWhere,
          ...buildLedgerCursorCondition(pagination),
        },
        select: {
          id: true,
          source: true,
          changeAmount: true,
          description: true,
          relatedPromoRecordId: true,
          relatedPlanType: true,
          relatedUser: true,
          createdAt: true,
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: pagination.limit + 1,
      }),
      // 与商家端保持同一口径：待结算 = 处理中(pending + approved)提现豆之和。
      // 「总获得 - 总提现 - 余额」在申请时同步增减，恒不变，无法反映处理中金额。
      this.prisma.partnerWithdrawal.aggregate({
        where: {
          status: {
            in: [
              PartnerWithdrawalStatus.pending,
              PartnerWithdrawalStatus.approved,
            ],
          },
          store: adminStoreWhere,
        },
        _sum: { beanAmount: true },
      }),
    ]);

    const aggregatedPartner: PulseDeveloperBeanPartnerRecord = {
      status: 'approved',
      beanBalance: partnerTotals._sum.beanBalance ?? 0,
      totalEarnedBeans: partnerTotals._sum.totalEarnedBeans ?? 0,
      totalWithdrawnBeans: partnerTotals._sum.totalWithdrawnBeans ?? 0,
    };

    const overview = buildBeanOverview(
      aggregatedPartner,
      pendingAgg._sum.beanAmount ?? 0,
    );
    const page = sliceLedgerRows(logRows, pagination.limit);

    return {
      approvedPartner: null,
      approvedPartners: [],
      overview,
      items: page.rows.map((log) => this.mapDeveloperBeanLog(log)),
      hasMore: page.hasMore,
      nextCursor: page.nextCursor,
    };
  }

  private mapDeveloperBeanLog(
    log: PulseDeveloperBeanLogRecord,
  ): PlatformMembershipBeanLogsResponseDto['items'][number] {
    const type: PlatformMembershipBeanLogsResponseDto['items'][number]['type'] =
      log.source === 'withdrawal'
        ? 'withdraw'
        : log.changeAmount > 0
          ? 'earn'
          : 'spend';

    return {
      id: String(log.id),
      amount: log.changeAmount,
      type,
      source: log.source,
      description: log.description,
      relatedPromoId: log.relatedPromoRecordId
        ? String(log.relatedPromoRecordId)
        : undefined,
      relatedPlanType: log.relatedPlanType ?? undefined,
      relatedUser: log.relatedUser ?? undefined,
      createdAt: log.createdAt.getTime(),
    };
  }
}

/** 把按 changeType 分组的积分变动汇总拆成「累计获得 / 累计消耗」。 */
function sumPointsChanges(
  rows: Array<{
    changeType: string;
    _sum: { changeAmount: number | null };
  }>,
): { earnedPoints: number; spentPoints: number } {
  let earnedPoints = 0;
  let spentPoints = 0;

  for (const row of rows) {
    const amount = row._sum.changeAmount ?? 0;
    if (row.changeType === 'increase') {
      earnedPoints = amount;
    } else if (row.changeType === 'decrease') {
      spentPoints = amount;
    }
  }

  return { earnedPoints, spentPoints };
}

/** `(createdAt, id)` 倒序游标条件，积分 / 豆流水共用。 */
type LedgerCursorCondition = {
  AND: Array<{
    OR: Array<
      { createdAt: { lt: Date } } | { createdAt: Date; id: { lt: number } }
    >;
  }>;
};

function buildLedgerCursorCondition(
  pagination: LedgerPagination,
): Partial<LedgerCursorCondition> {
  if (!pagination.cursor) {
    return {};
  }

  const { cursor } = pagination;
  return {
    AND: [
      {
        OR: [
          { createdAt: { lt: cursor.createdAt } },
          { createdAt: cursor.createdAt, id: { lt: cursor.id } },
        ],
      },
    ],
  };
}

/** 多取一条判断 hasMore，返回页数据与下一页游标。 */
function sliceLedgerRows<T extends { id: number; createdAt: Date }>(
  rows: T[],
  limit: number,
): { rows: T[]; hasMore: boolean; nextCursor: string | null } {
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  return {
    rows: pageRows,
    hasMore,
    nextCursor: hasMore
      ? encodeLedgerCursor(pageRows[pageRows.length - 1] ?? null)
      : null,
  };
}
