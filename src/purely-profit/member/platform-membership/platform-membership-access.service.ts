import { ForbiddenException, Injectable } from '@nestjs/common';
import {
  EmployeeStatus,
  StoreSubAccountRole,
  StoreSubAccountStatus,
} from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  buildCategoryQuotaExceededMessage,
  buildEmployeeQuotaExceededMessage,
  buildProductQuotaExceededMessage,
  buildSpaceQuotaExceededMessage,
  buildSubAccountQuotaOutOfRangeMessage,
  MEMBERSHIP_ACCESS_MESSAGES,
} from './platform-membership-access.messages';
import {
  loadPulseSubAccountQuotaSafe,
  loadStoreMembershipProfileSnapshot,
} from './platform-membership-access.profile.loader';
import {
  buildMembershipRuleSnapshot,
  buildSubAccountBenefitSnapshot,
  clampHistoryRangeByWindow,
  createSubAccountRoleSnapshot,
  getHistoryWindowStartFromDays,
  getSubAccountQuotaValidationIssue,
  type ClampedHistoryRange,
  type HistoryRange,
  type MembershipRuleSnapshot,
  type StoreMembershipProfileSnapshot,
  type SubAccountBenefitSnapshot,
  type SubAccountRoleSnapshot,
} from './platform-membership-access.shared';
import { ensureMembershipPlanDurationsFresh } from './membership-expiry.utils';
import type {
  EnsureCountQuotaAvailableParams,
  EnsureFeatureEnabledParams,
  HistoryRangeClamper,
  MembershipAccessContext,
} from './platform-membership-access.types';
import type { PrismaExecutor } from './platform-membership.types';

export type { MembershipRuntimeLevel } from './platform-membership-access.shared';
export type {
  HistoryRangeClamper,
  MembershipAccessContext,
} from './platform-membership-access.types';
export type {
  SubAccountBenefitSnapshot,
  SubAccountRoleSnapshot,
} from './platform-membership-access.shared';

@Injectable()
export class PlatformMembershipAccessService {
  constructor(private readonly prisma: PrismaService) {}

  async ensureProductQuotaAvailable(
    storeId: number,
    executor: PrismaExecutor = this.prisma,
  ): Promise<void> {
    await this.ensureCountQuotaAvailable({
      storeId,
      executor,
      getLimit: (snapshot) => snapshot.productLimit,
      getCurrentCount: () =>
        executor.product.count({
          where: { storeId, deletedAt: null },
        }),
      buildErrorMessage: buildProductQuotaExceededMessage,
    });
  }

  /**
   * 校验商品分类额度。
   *
   * `executor` 允许传入事务客户端，使「额度校验 + 分类写入」落在同一个事务与
   * 同一把 advisory lock 内，避免并发新增同时通过额度检查后突破上限。
   */
  async ensureCategoryQuotaAvailable(
    storeId: number,
    executor: PrismaExecutor = this.prisma,
  ): Promise<void> {
    await this.ensureCountQuotaAvailable({
      storeId,
      executor,
      getLimit: (snapshot) => snapshot.categoryLimit,
      getCurrentCount: () =>
        executor.productCategory.count({
          where: { storeId, deletedAt: null },
        }),
      buildErrorMessage: buildCategoryQuotaExceededMessage,
    });
  }

  /**
   * 校验在职员工额度。
   *
   * `executor` 允许传入事务客户端，使「额度校验 + 员工写入」落在同一个事务与
   * 同一把 advisory lock 内，避免并发新增同时通过额度检查后突破上限。
   */
  async ensureEmployeeQuotaAvailable(
    storeId: number,
    executor: PrismaExecutor = this.prisma,
  ): Promise<void> {
    await this.ensureCountQuotaAvailable({
      storeId,
      executor,
      getLimit: (snapshot) => snapshot.employeeLimit,
      getCurrentCount: () =>
        executor.employee.count({
          where: {
            storeId,
            deletedAt: null,
            status: EmployeeStatus.active,
          },
        }),
      buildErrorMessage: buildEmployeeQuotaExceededMessage,
    });
  }

  async ensureSpaceQuotaAvailable(
    storeId: number,
    executor: PrismaExecutor = this.prisma,
  ): Promise<void> {
    await this.ensureCountQuotaAvailable({
      storeId,
      executor,
      getLimit: (snapshot) => snapshot.spaceLimit,
      getCurrentCount: () =>
        executor.space.count({
          where: { storeId, deletedAt: null },
        }),
      buildErrorMessage: buildSpaceQuotaExceededMessage,
    });
  }

  async ensureFinanceFeatureEnabled(
    storeId: number,
    callerIsSubAccount = false,
  ): Promise<void> {
    await this.ensureFeatureEnabled({
      storeId,
      callerIsSubAccount,
      isEnabled: (snapshot) => snapshot.financeEnabled,
      errorMessage: MEMBERSHIP_ACCESS_MESSAGES.financeDisabled,
    });
  }

  async ensureMarketingFeatureEnabled(
    storeId: number,
    callerIsSubAccount = false,
  ): Promise<void> {
    await this.ensureFeatureEnabled({
      storeId,
      callerIsSubAccount,
      isEnabled: (snapshot) => snapshot.marketingEnabled,
      errorMessage: MEMBERSHIP_ACCESS_MESSAGES.marketingDisabled,
    });
  }

  async ensureReportExportEnabled(
    storeId: number,
    callerIsSubAccount = false,
  ): Promise<void> {
    await this.ensureFeatureEnabled({
      storeId,
      callerIsSubAccount,
      isEnabled: (snapshot) => snapshot.reportExportEnabled,
      errorMessage: MEMBERSHIP_ACCESS_MESSAGES.reportExportDisabled,
    });
  }

  async getHistoryWindowStart(
    storeId: number,
    callerIsSubAccount = false,
  ): Promise<number | null> {
    if (callerIsSubAccount) {
      return null;
    }

    const snapshot = await this.getStoreRuleSnapshot(storeId);
    if (snapshot.historyDays === null) {
      return null;
    }

    return getHistoryWindowStartFromDays(snapshot.historyDays);
  }

  /**
   * 一次读取门店会员历史窗口，返回可在本次请求内复用的区间裁剪器。
   *
   * 报表类接口通常要裁剪「当前 + 上一」两个区间，且上一区间必须基于裁剪后的
   * 当前区间推算（两步天然串行）。逐次调用 clampHistoryRange 会重复读取同一行
   * 会员档案；把读档与裁剪拆开后，同一请求只读一次，裁剪本身仍是同步纯计算。
   */
  async createHistoryRangeClamper(
    storeId: number,
    callerIsSubAccount = false,
  ): Promise<HistoryRangeClamper> {
    const historyWindowStart = await this.getHistoryWindowStart(
      storeId,
      callerIsSubAccount,
    );
    return {
      clamp: (range: HistoryRange): ClampedHistoryRange =>
        clampHistoryRangeByWindow(range, historyWindowStart),
    };
  }

  async clampHistoryRange(
    storeId: number,
    range: HistoryRange,
    callerIsSubAccount = false,
  ): Promise<ClampedHistoryRange> {
    const clamper = await this.createHistoryRangeClamper(
      storeId,
      callerIsSubAccount,
    );
    return clamper.clamp(range);
  }

  /**
   * 一次读档产出「规则快照 + 历史区间裁剪器」，供同一请求内的多处判定复用。
   *
   * 此前「功能开通校验」与「历史窗口裁剪」各自读一次会员档案：财务概览单请求
   * 要读 3 次同一行（1 次功能门 + 2 次区间裁剪），报表导出场景达到 4 次。
   * 合并为一次读档后，同一请求内无论判定多少次都只有 1 次查询。
   */
  async createMembershipAccessContext(
    storeId: number,
    callerIsSubAccount = false,
  ): Promise<MembershipAccessContext> {
    if (callerIsSubAccount) {
      return {
        snapshot: null,
        clamp: (range: HistoryRange) => clampHistoryRangeByWindow(range, null),
      };
    }

    const snapshot = await this.getStoreRuleSnapshot(storeId);
    const historyWindowStart =
      snapshot.historyDays === null
        ? null
        : getHistoryWindowStartFromDays(snapshot.historyDays);

    return {
      snapshot,
      clamp: (range: HistoryRange) =>
        clampHistoryRangeByWindow(range, historyWindowStart),
    };
  }

  /**
   * 读取门店子账号权益快照。
   *
   * executor 用于在事务内复用同一连接：续费定价等「同一事务内既要读快照又要读
   * 锁定价」的场景必须显式传入事务客户端，否则快照会落在事务外、与事务内其它
   * 读取不在同一快照视图上。
   *
   * `preloadedProfile` 用于调用方已经加载过同一行档案的场景（如 Pulse 会员详情），
   * 传入后不再重复 findUnique；显式传 null 表示「确认该门店没有档案行」。
   */
  async getSubAccountBenefitSnapshot(
    storeId: number,
    executor: PrismaExecutor = this.prisma,
    preloadedProfile?: StoreMembershipProfileSnapshot | null,
  ): Promise<SubAccountBenefitSnapshot> {
    await ensureMembershipPlanDurationsFresh(executor);
    if (preloadedProfile !== undefined) {
      return buildSubAccountBenefitSnapshot(
        preloadedProfile
          ? {
              ...preloadedProfile,
              pulseSubAccountQuota:
                preloadedProfile.pulseSubAccountQuota ?? null,
            }
          : null,
      );
    }

    const profile = await loadStoreMembershipProfileSnapshot(executor, storeId);
    const pulseQuota = await loadPulseSubAccountQuotaSafe(executor, storeId);
    return buildSubAccountBenefitSnapshot(
      profile ? { ...profile, pulseSubAccountQuota: pulseQuota } : null,
    );
  }

  async getSubAccountQuota(storeId: number): Promise<number> {
    const snapshot = await this.getSubAccountBenefitSnapshot(storeId);
    return snapshot.quota;
  }

  async isSubAccountFeatureEnabled(storeId: number): Promise<boolean> {
    const snapshot = await this.getSubAccountBenefitSnapshot(storeId);
    return snapshot.enabled;
  }

  async ensureSubAccountConfigurable(
    storeId: number,
    requestedQuota: number,
    executor: PrismaExecutor = this.prisma,
  ): Promise<void> {
    this.assertValidSubAccountQuota(requestedQuota);
    const snapshot = await this.getSubAccountBenefitSnapshot(storeId, executor);
    if (requestedQuota === 0) {
      return;
    }

    if (!snapshot.eligible) {
      throw new ForbiddenException(
        MEMBERSHIP_ACCESS_MESSAGES.subAccountNotEligible,
      );
    }
  }

  async ensureSubAccountHandoverEnabled(storeId: number): Promise<void> {
    const snapshot = await this.getSubAccountBenefitSnapshot(storeId);
    if (!snapshot.enabled) {
      throw new ForbiddenException(
        MEMBERSHIP_ACCESS_MESSAGES.subAccountHandoverDisabled,
      );
    }
  }

  resolveSubAccountRoleSnapshot(
    role: StoreSubAccountRole,
    status: StoreSubAccountStatus,
    canAccessHome: boolean,
    canUseHandover: boolean,
  ): SubAccountRoleSnapshot {
    return createSubAccountRoleSnapshot(
      role,
      status,
      canAccessHome,
      canUseHandover,
    );
  }

  private assertValidSubAccountQuota(quota: number): void {
    const validationIssue = getSubAccountQuotaValidationIssue(quota);
    if (validationIssue === 'not_integer') {
      throw new ForbiddenException(
        MEMBERSHIP_ACCESS_MESSAGES.subAccountQuotaMustBeInteger,
      );
    }

    if (validationIssue === 'out_of_range') {
      throw new ForbiddenException(buildSubAccountQuotaOutOfRangeMessage());
    }
  }

  private async ensureCountQuotaAvailable(
    params: EnsureCountQuotaAvailableParams,
  ): Promise<void> {
    const snapshot = await this.getStoreRuleSnapshot(
      params.storeId,
      params.executor,
    );
    const limit = params.getLimit(snapshot);
    if (limit === null) {
      return;
    }

    const currentCount = await params.getCurrentCount();
    if (currentCount >= limit) {
      throw new ForbiddenException(
        params.buildErrorMessage(limit, currentCount),
      );
    }
  }

  private async ensureFeatureEnabled(
    params: EnsureFeatureEnabledParams,
  ): Promise<void> {
    if (params.callerIsSubAccount) {
      return;
    }

    const snapshot = await this.getStoreRuleSnapshot(params.storeId);
    if (!params.isEnabled(snapshot)) {
      throw new ForbiddenException(params.errorMessage);
    }
  }

  private async getStoreRuleSnapshot(
    storeId: number,
    executor: PrismaExecutor = this.prisma,
  ): Promise<MembershipRuleSnapshot> {
    await ensureMembershipPlanDurationsFresh(executor);
    const profile = await loadStoreMembershipProfileSnapshot(executor, storeId);
    return buildMembershipRuleSnapshot(profile);
  }
}
