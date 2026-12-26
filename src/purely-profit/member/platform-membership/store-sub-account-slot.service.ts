import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  EmployeeStatus,
  Prisma,
  StoreSubAccountRole,
  StoreSubAccountStatus,
} from '@prisma/client';
import {
  PrismaService,
  TX_TIMEOUT_MEDIUM,
} from '../../../prisma/prisma.service';
import { PlatformMembershipAccessService } from './platform-membership-access.service';
import { SUB_ACCOUNT_QUOTA_MAX } from './platform-membership-access.shared';
import { acquireStoreSubAccountWriteLock } from './store-sub-account-lock.shared';
import { syncSubAccountSlotsToQuota } from './store-sub-account-slot-sync.shared';
import { StoreSubAccountLoginService } from './store-sub-account-login.service';
import { StoreSubAccountReadService } from './store-sub-account-read.service';
import type {
  StoreSubAccountSummary,
  UpdateStoreSubAccountSlotInput,
} from './store-sub-account.types';

type PrismaClientOrTransaction = PrismaService | Prisma.TransactionClient;

@Injectable()
export class StoreSubAccountSlotService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly membershipAccessService: PlatformMembershipAccessService,
    private readonly storeSubAccountLoginService: StoreSubAccountLoginService,
    private readonly storeSubAccountReadService: StoreSubAccountReadService,
  ) {}

  async updateQuota(
    storeId: number,
    quota: number,
    operatorUserId: number,
    reason?: string,
  ): Promise<StoreSubAccountSummary> {
    await this.membershipAccessService.ensureSubAccountConfigurable(
      storeId,
      quota,
    );
    // 服务端需在事务内持有门店级 advisory lock 后再读快照：否则并发配额调整
    // 会读到同一份 oldQuota，审计失真且槽位同步互相覆盖。
    await this.prisma.$transaction(async (tx) => {
      await acquireStoreSubAccountWriteLock(tx, storeId);
      await this.applyQuotaChange(tx, storeId, quota, operatorUserId, reason);
    });

    return this.storeSubAccountReadService.getStoreSubAccountSummary(storeId);
  }

  /** 在调用方事务内调整配额（设置会员等级与配额原子落库）。 */
  async updateQuotaInTransaction(
    tx: Prisma.TransactionClient,
    storeId: number,
    quota: number,
    operatorUserId: number,
    reason?: string,
  ): Promise<void> {
    await acquireStoreSubAccountWriteLock(tx, storeId);
    await this.membershipAccessService.ensureSubAccountConfigurable(
      storeId,
      quota,
      tx,
    );
    await this.applyQuotaChange(tx, storeId, quota, operatorUserId, reason);
  }

  /**
   * 按成交价快照补齐子账号配额（只增不减）。
   *
   * 历史/异常数据可能出现「快照记了子账号数量与加价、但 pulseSubAccountQuota
   * 为空」；续费生效时按快照数量补开配额与槽位，保证收了加价就真能用子账号。
   */
  async provisionQuotaFromDealSnapshot(
    tx: Prisma.TransactionClient,
    storeId: number,
    quota: number,
    reason: string,
  ): Promise<boolean> {
    const normalized = Math.trunc(quota);
    if (!Number.isFinite(normalized) || normalized <= 0) {
      return false;
    }

    const nextQuota = Math.min(normalized, SUB_ACCOUNT_QUOTA_MAX);
    await acquireStoreSubAccountWriteLock(tx, storeId);
    const current =
      await this.membershipAccessService.getSubAccountBenefitSnapshot(
        storeId,
        tx,
      );
    if (!current.eligible || current.rawQuota >= nextQuota) {
      return false;
    }

    await this.applyQuotaChange(tx, storeId, nextQuota, null, reason);
    return true;
  }

  private async applyQuotaChange(
    tx: Prisma.TransactionClient,
    storeId: number,
    quota: number,
    operatorUserId: number | null,
    reason?: string,
  ): Promise<boolean> {
    const current =
      await this.membershipAccessService.getSubAccountBenefitSnapshot(
        storeId,
        tx,
      );
    // 配额没变化时不做任何槽位/审计写入：避免同值保存重置槽位状态、污染审计
    if (current.rawQuota === quota) {
      return false;
    }

    await tx.storeMembershipProfile.upsert({
      where: { storeId },
      create: {
        storeId,
        pulseSubAccountQuota: quota,
        totalPoints: 0,
        availablePoints: 0,
      },
      update: {
        pulseSubAccountQuota: quota,
      },
    });
    await syncSubAccountSlotsToQuota({
      tx,
      storeId,
      previousQuota: current.rawQuota,
      quota,
      revokeEmployeeLoginAccounts: (targetStoreId, employeeIds, executor) =>
        this.storeSubAccountLoginService.revokeEmployeeLoginAccounts(
          targetStoreId,
          employeeIds,
          executor,
        ),
    });
    await tx.storeSubAccountQuotaAudit.create({
      data: {
        storeId,
        oldQuota: current.rawQuota,
        newQuota: quota,
        operatorUserId,
        reason: reason?.trim() || null,
      },
    });
    return true;
  }

  async updateSlot(
    storeId: number,
    input: UpdateStoreSubAccountSlotInput,
  ): Promise<StoreSubAccountSummary> {
    // 额度校验、登录凭证创建、槽位 upsert 必须在同一事务内完成：
    // 拆成先后两次独立写时，「收缩额度（updateQuota）」与「配置高序号槽位（updateSlot）」
    // 并发会互相覆盖——被 disabled 的槽位可能被重新写回 active，且该槽位员工的登录凭证
    // 已创建完成，于是出现超出配额、仍可登录的幽灵子账号。
    await this.prisma.$transaction(
      async (tx) => {
        await acquireStoreSubAccountWriteLock(tx, storeId);
        // 事务内重读额度快照（走 tx 连接），确保读到的是提交后的最新额度
        const entitlement =
          await this.membershipAccessService.getSubAccountBenefitSnapshot(
            storeId,
            tx,
          );
        if (!entitlement.enabled) {
          throw new BadRequestException(
            '当前门店未启用子账号额度，无法配置子账号槽位',
          );
        }

        if (input.slotIndex < 1 || input.slotIndex > entitlement.quota) {
          throw new BadRequestException('子账号槽位超出当前已配置额度');
        }

        const existingSlot = await tx.storeSubAccount.findUnique({
          where: {
            storeId_slotIndex: { storeId, slotIndex: input.slotIndex },
          },
          select: { employeeId: true },
        });

        const employee = await this.resolveAssignedEmployee(
          tx,
          storeId,
          input.employeeId,
        );

        if (employee && employee.id !== existingSlot?.employeeId) {
          const occupied = await tx.storeSubAccount.findFirst({
            where: {
              storeId,
              employeeId: employee.id,
              isAssigned: true,
              slotIndex: { not: input.slotIndex },
            },
            select: { slotIndex: true },
          });
          if (occupied) {
            throw new BadRequestException(
              `该员工已分配至子账号槽位 ${occupied.slotIndex}`,
            );
          }
        }

        if (
          !employee &&
          (input.initialPassword || input.loginAccount !== undefined)
        ) {
          throw new BadRequestException('未分配员工时不能配置子账号登录信息');
        }

        if (
          employee &&
          (input.initialPassword || input.loginAccount !== undefined)
        ) {
          await this.storeSubAccountLoginService.ensureEmployeeHasLoginAccount(
            storeId,
            employee.id,
            {
              password: input.initialPassword,
              loginAccount: input.loginAccount,
            },
            tx,
          );
        }

        const status = input.status ?? StoreSubAccountStatus.active;
        const canAccessHome =
          input.canAccessHome ?? status === StoreSubAccountStatus.active;
        // 交班参与权按角色强制派生：财务视角永不参与交班（仅保留 handover:view
        // 只读审计查看），其他角色未显式指定时跟随槽位启用状态。
        // 与员工分配路径（deriveSubAccountCanUseHandover）保持同一口径，
        // 避免经槽位路径创建的财务子账号获得交班事务权限。
        const canUseHandover =
          input.role === StoreSubAccountRole.finance
            ? false
            : (input.canUseHandover ?? status === StoreSubAccountStatus.active);

        await tx.storeSubAccount.upsert({
          where: {
            storeId_slotIndex: {
              storeId,
              slotIndex: input.slotIndex,
            },
          },
          create: {
            storeId,
            slotIndex: input.slotIndex,
            role: input.role,
            status,
            employeeId: employee?.id ?? null,
            isAssigned: Boolean(employee),
            assignedAt: employee ? new Date() : null,
            canAccessHome,
            canUseHandover,
          },
          update: {
            role: input.role,
            status,
            employeeId: employee?.id ?? null,
            isAssigned: Boolean(employee),
            assignedAt: employee ? new Date() : null,
            canAccessHome,
            canUseHandover,
          },
        });

        // 槽位被清空或换人：原员工失去子账号席位，必须吊销其登录凭证。
        // 否则机主（StaffRole.manager）等账号会残留可登录状态，绕过子账号席位回收。
        const previousEmployeeId = existingSlot?.employeeId ?? null;
        if (
          previousEmployeeId !== null &&
          previousEmployeeId !== (employee?.id ?? null)
        ) {
          await this.storeSubAccountLoginService.revokeEmployeeLoginAccounts(
            storeId,
            [previousEmployeeId],
            tx,
          );
        }
      },
      { timeout: TX_TIMEOUT_MEDIUM },
    );

    return this.storeSubAccountReadService.getStoreSubAccountSummary(storeId);
  }

  private async resolveAssignedEmployee(
    db: PrismaClientOrTransaction,
    storeId: number,
    employeeId: number | null | undefined,
  ): Promise<{ id: number } | null> {
    if (employeeId === undefined || employeeId === null) {
      return null;
    }

    const employee = await db.employee.findFirst({
      where: {
        id: employeeId,
        storeId,
        deletedAt: null,
        status: EmployeeStatus.active,
      },
      select: { id: true },
    });
    if (!employee) {
      throw new NotFoundException('目标员工不存在或未处于在职状态');
    }

    return employee;
  }
}
