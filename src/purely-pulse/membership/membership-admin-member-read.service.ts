import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { loadPlanCatalog } from '../../purely-profit/member/platform-membership/platform-membership.query';
import { ensureMembershipPlanDurationsFresh } from '../../purely-profit/member/platform-membership/membership-expiry.utils';
import { StoreMembershipLockedPriceService } from '../../purely-profit/member/platform-membership/store-membership-locked-price.service';
import type { StoreMembershipProfileSnapshot } from '../../purely-profit/member/platform-membership/platform-membership-access.shared';
import { buildPulseMembershipAdminMemberDetailCacheKey } from '../pulse.cache-keys';
import type { PulseMemberDetailDto } from './dto/pulse-membership-admin-member-detail.response.dto';
import { PulseMembershipAccessService } from './membership-access.service';
import { buildAdminMemberDetailSnapshot } from './membership-admin-member-read.builder';
import {
  countAdminPromoRecords,
  fetchAdminMemberSnapshot,
  fetchAdminMembershipProfile,
  fetchAdminPaidOrders,
  type AdminMemberSnapshotRow,
} from './membership-admin-member-read.query';
import {
  fetchAdminRenewalPriceAuditPage,
  fetchAdminSubAccountQuotaAuditPage,
} from './membership-admin-audit.query';
import { PULSE_ADMIN_MEMBER_HISTORY_LIMIT } from './dto/pulse-membership-admin-members.constants';
import type { PulseAdminMemberDetailSnapshot } from './membership-admin-member-read.types';
import { buildPulseAdminMemberDetail } from './membership-admin-member-detail.builder';
import { PulseMembershipAdminSubAccountReadService } from './membership-admin-sub-account-read.service';
import type {
  PulseAdminMembershipProfileRecord,
  PulseAdminPartnerRecord,
  PulseAdminStoreRecord,
} from './membership.types';
import type { PulseAdminPaidOrderTotals } from './membership-admin-member-read.types';

/**
 * 会员详情快照 Redis 缓存 TTL（秒）。
 *
 * 详情页一次请求内部并发 10+ 个查询，多端同时刷新会员详情时会冲击 DB。
 * 加 15s TTL Redis 缓存后，同一门店的详情在窗口内只走一次 DB，
 * 且所有副本共享同一份缓存（原先进程内 Map 无法跨实例共享）。
 * 写路径（充值 / 调级 / 封禁）后最多延迟 15s 生效，可接受。
 */
const MEMBER_DETAIL_CACHE_TTL_SECONDS = 15;

/**
 * 会员读服务：只做编排（并发取数 → 装配 → 映射成 DTO）。
 *
 * 取数见 `membership-admin-member-read.query` / `membership-admin-audit.query`，
 * 行 → 装配结构的折算见 `membership-admin-member-read.builder`，
 * 装配结构 → DTO 的展示口径见 `membership-admin-member.builder`。
 *
 * 列表的分页 / 过滤 / 排序已整体下推数据库（`membership-admin-member-page.query`），
 * 不再在这里做全量内存装配。
 */
@Injectable()
export class PulseMembershipAdminMemberReadService {
  private readonly logger = new Logger(
    PulseMembershipAdminMemberReadService.name,
  );

  constructor(
    private readonly prisma: PrismaService,
    private readonly redisService: RedisService,
    private readonly accessService: PulseMembershipAccessService,
    private readonly subAccountReadService: PulseMembershipAdminSubAccountReadService,
    private readonly lockedPriceService: StoreMembershipLockedPriceService,
  ) {}

  async buildAdminMemberDetail(storeId: number): Promise<PulseMemberDetailDto> {
    const redisKey = buildPulseMembershipAdminMemberDetailCacheKey(storeId);
    const cached =
      await this.redisService.getJson<PulseMemberDetailDto>(redisKey);
    if (cached) {
      return cached;
    }

    const snapshot = await this.loadAdminMemberDetailSnapshot(storeId);
    const dto = buildPulseAdminMemberDetail(snapshot);

    await this.redisService.setJson(
      redisKey,
      dto,
      MEMBER_DETAIL_CACHE_TTL_SECONDS,
    );
    return dto;
  }

  /**
   * 删除单个会员详情缓存。
   *
   * 所有会改写详情的写路径完成后都要调用：详情页在写操作成功后立刻静默重拉，
   * 不删 key 会在 15s TTL 内把旧快照重新读回来（封禁的乐观更新也会被覆盖）。
   */
  async invalidateAdminMemberDetail(storeId: number): Promise<void> {
    await this.redisService.del(
      buildPulseMembershipAdminMemberDetailCacheKey(storeId),
    );
  }

  async findMembershipProfileByStoreId(
    storeId: number,
  ): Promise<PulseAdminMembershipProfileRecord | null> {
    return fetchAdminMembershipProfile(this.prisma, storeId, (message) =>
      this.logger.warn(message),
    );
  }

  /**
   * 把合并快照行映射成详情 builder 所需的 store / profile / partner / totals / banReason。
   *
   * 原先这 5 份数据各自走一条 DB 查询（5 次往返），现在由一条 LATERAL JOIN SQL
   * 一次拿回，这里只做行 → 类型化对象的映射。
   */
  private static mapSnapshotRow(row: AdminMemberSnapshotRow): {
    store: PulseAdminStoreRecord;
    profile: PulseAdminMembershipProfileRecord | null;
    paidOrderTotals: PulseAdminPaidOrderTotals;
    partner: PulseAdminPartnerRecord | null;
    banReason: string | null;
  } {
    const store: PulseAdminStoreRecord = {
      id: row.storeId,
      name: row.storeName,
      contactPhone: row.contactPhone,
      createdAt: row.storeCreatedAt,
      updatedAt: row.storeUpdatedAt,
      deletedAt: row.storeDeletedAt,
      owner: {
        email: row.ownerEmail,
        name: row.ownerName,
        realName: row.ownerRealName,
        avatar: row.ownerAvatar,
        wechatPhone: row.ownerWechatPhone,
        lastActiveAt: row.ownerLastActiveAt,
      },
    };

    // LEFT JOIN 是否命中以 profileStoreId 为准：降级为免费后 currentPlanId/expiresAt 都为空，
    // 但 profile 行仍存在（previousPlanId / pulseSubAccountQuota 仍需保留），不能当成无档案
    const hasProfileRow =
      row.profileStoreId !== undefined
        ? row.profileStoreId !== null
        : row.profileExpiresAt !== null ||
          row.profileCurrentPlanId !== null ||
          row.profilePreviousPlanId !== null ||
          (row.profilePulseSubAccountQuota ?? null) !== null;
    const profile: PulseAdminMembershipProfileRecord | null = hasProfileRow
      ? {
          currentPlanId:
            row.profileCurrentPlanId as PulseAdminMembershipProfileRecord['currentPlanId'],
          previousPlanId: (row.profilePreviousPlanId ??
            null) as PulseAdminMembershipProfileRecord['previousPlanId'],
          startsAt: row.profileStartsAt,
          expiresAt: row.profileExpiresAt,
          totalPoints: row.profileTotalPoints,
          availablePoints: row.profileAvailablePoints,
          subAccountQuota: row.profileSubAccountQuota ?? 0,
          pulseSubAccountQuota: row.profilePulseSubAccountQuota ?? null,
        }
      : null;

    const paidOrderTotals: PulseAdminPaidOrderTotals = {
      rechargeCount: row.rechargeCount,
      adminGrantCount: row.adminGrantCount,
      totalRecharged: row.rechargedAmountFen,
    };

    const partner: PulseAdminPartnerRecord | null =
      row.partnerId !== null
        ? {
            id: row.partnerId,
            status: row.partnerStatus as PulseAdminPartnerRecord['status'],
            beanBalance: row.partnerBeanBalance ?? 0,
            totalEarnedBeans: row.partnerTotalEarnedBeans ?? 0,
            totalWithdrawnBeans: row.partnerTotalWithdrawnBeans ?? 0,
          }
        : null;

    return {
      store,
      profile,
      paidOrderTotals,
      partner,
      banReason: row.banReason,
    };
  }

  private async loadAdminMemberDetailSnapshot(
    storeId: number,
  ): Promise<PulseAdminMemberDetailSnapshot> {
    await ensureMembershipPlanDurationsFresh(this.prisma);
    // 一次 LATERAL JOIN 拿回 store + owner + profile + banReason + metrics + partner，
    // 原先需要 5 个独立查询（2 次在第一阶段 + 3 次在第二阶段），现在合并为 1 次。
    const snapshotRow = await fetchAdminMemberSnapshot(this.prisma, storeId);
    if (!snapshotRow) {
      throw new NotFoundException('目标门店不存在');
    }

    const { store, profile, paidOrderTotals, partner, banReason } =
      PulseMembershipAdminMemberReadService.mapSnapshotRow(snapshotRow);

    // 第二阶段：只剩 6 路并发（原 10 路），其中 subAccountSummary 依赖 profile。
    const [
      paidOrders,
      promoCount,
      subAccountSummary,
      lockedPrices,
      planCatalog,
      renewalPriceAuditPage,
      subAccountQuotaAuditPage,
    ] = await Promise.all([
      fetchAdminPaidOrders(
        this.prisma,
        storeId,
        PULSE_ADMIN_MEMBER_HISTORY_LIMIT,
      ),
      countAdminPromoRecords(this.prisma, storeId),
      this.subAccountReadService.buildAdminSubAccountDetail(
        storeId,
        this.toBenefitProfileSnapshot(profile),
      ),
      this.lockedPriceService.listLockedPrices(storeId),
      loadPlanCatalog(this.prisma),
      fetchAdminRenewalPriceAuditPage(
        this.prisma,
        storeId,
        PULSE_ADMIN_MEMBER_HISTORY_LIMIT,
      ),
      fetchAdminSubAccountQuotaAuditPage(
        this.prisma,
        storeId,
        PULSE_ADMIN_MEMBER_HISTORY_LIMIT,
      ),
    ]);

    return buildAdminMemberDetailSnapshot({
      store,
      profile,
      paidOrders,
      paidOrderTotals,
      partner,
      promoCount,
      subAccountSummary,
      lockedPrices,
      planCatalog,
      renewalPriceAuditRows: renewalPriceAuditPage.rows,
      renewalPriceAuditCount: renewalPriceAuditPage.total,
      subAccountQuotaAudits: subAccountQuotaAuditPage.rows,
      subAccountQuotaAuditCount: subAccountQuotaAuditPage.total,
      banReason,
    });
  }

  /**
   * 把管理端档案行收敛成平台权益快照所需的字段子集。
   *
   * 详情页读到的档案列是权益判定的超集（还含积分），这里只挑快照需要的字段，
   * 保证透传给 `getSubAccountBenefitSnapshot` 时不再触达数据库。
   */
  private toBenefitProfileSnapshot(
    profile: PulseAdminMembershipProfileRecord | null,
  ): StoreMembershipProfileSnapshot | null {
    if (!profile) {
      return null;
    }

    return {
      currentPlanId: profile.currentPlanId,
      previousPlanId: profile.previousPlanId ?? null,
      startsAt: profile.startsAt ?? null,
      expiresAt: profile.expiresAt,
      subAccountQuota: profile.subAccountQuota,
      pulseSubAccountQuota: profile.pulseSubAccountQuota,
    };
  }
}
