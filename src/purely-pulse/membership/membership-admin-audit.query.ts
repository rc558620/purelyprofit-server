import type { PrismaService } from '../../prisma/prisma.service';
import { loadAdminOperatorNames } from './membership-admin-query.helper';
import type { PulseAdminRenewalPriceAuditRow } from './membership-admin-member-read.types';
import type { PulseAdminSubAccountQuotaAuditRecord } from './membership.types';

/**
 * 会员详情「操作记录」tab 的审计取数层。
 *
 * 每个 tab 既要一页明细、又要「共 N 条」的精确总数。原来的 `findMany` + `count`
 * 是两个独立往返；这里用批量 `$transaction` 把两条语句合并成一次往返，
 * 同时保证行与总数来自同一快照。
 */

/** 审计记录分页：一页明细 + 精确总数（同一事务批量提交，只占一次往返）。 */
export interface PulseAdminAuditPage<T> {
  rows: T[];
  total: number;
}

/** 调整续费价审计（新→旧）；只存 planId，档位名由套餐目录补全。 */
export async function fetchAdminRenewalPriceAuditPage(
  prisma: PrismaService,
  storeId: number,
  limit: number,
): Promise<PulseAdminAuditPage<PulseAdminRenewalPriceAuditRow>> {
  const [rows, total] = await prisma.$transaction([
    prisma.storeMembershipPriceOverrideAudit.findMany({
      where: { storeId },
      select: {
        id: true,
        planId: true,
        oldPrice: true,
        newPrice: true,
        operatorName: true,
        createdAt: true,
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit,
    }),
    prisma.storeMembershipPriceOverrideAudit.count({ where: { storeId } }),
  ]);

  return { rows, total };
}

/**
 * 子账号额度变更审计（新→旧）分页。
 *
 * 审计行只有 `operatorUserId`：用户改名后历史行会跟着变，但至少比显示一串 id 强；
 * 查不到用户（已注销 / 早期数据）时回落 null，前端按「平台操作」兜底展示。
 */
export async function fetchAdminSubAccountQuotaAuditPage(
  prisma: PrismaService,
  storeId: number,
  limit: number,
): Promise<PulseAdminAuditPage<PulseAdminSubAccountQuotaAuditRecord>> {
  const [rows, total] = await prisma.$transaction([
    prisma.storeSubAccountQuotaAudit.findMany({
      where: { storeId },
      select: {
        id: true,
        oldQuota: true,
        newQuota: true,
        operatorUserId: true,
        reason: true,
        createdAt: true,
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit,
    }),
    prisma.storeSubAccountQuotaAudit.count({ where: { storeId } }),
  ]);

  const operatorIds = [
    ...new Set(
      rows
        .map((row) => row.operatorUserId)
        .filter((id): id is number => typeof id === 'number'),
    ),
  ];
  // 空 id 集合不查库：既省一次往返，也避免 mock 环境下多打一枪
  const nameById =
    operatorIds.length === 0
      ? new Map<number, string>()
      : await loadAdminOperatorNames(prisma, operatorIds);

  return {
    rows: rows.map((row) => ({
      id: row.id,
      oldQuota: row.oldQuota,
      newQuota: row.newQuota,
      operatorName:
        typeof row.operatorUserId === 'number'
          ? (nameById.get(row.operatorUserId) ?? null)
          : null,
      reason: row.reason,
      createdAt: row.createdAt,
    })),
    total,
  };
}
