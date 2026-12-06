import { PartnerWithdrawalStatus, Prisma } from '@prisma/client';
import type { PulseEarningsLogTypeValue } from './dto/pulse-growth-earnings.dto';
import type { PrismaService } from '../../prisma/prisma.service';

export type BeanSourceValue =
  | 'promo_reward'
  | 'deduct_payment'
  | 'withdrawal'
  | 'admin_adjust';

export interface PartnerBeanLogRecord {
  id: number;
  source: BeanSourceValue;
  changeAmount: number;
  description: string;
  relatedPromoRecordId: number | null;
  relatedUser: string | null;
  createdAt: Date;
}

export interface EarningsApprovedPartnerRecord {
  id: number;
  status: string;
  name: string | null;
  phone: string | null;
  beanBalance: number;
  totalEarnedBeans: number;
  totalWithdrawnBeans: number;
  joinedAt: Date | null;
  paymentAccountType: 'wechat' | 'alipay' | 'bank' | null;
  paymentAccountNo: string | null;
  paymentAccountName: string | null;
  store?: {
    owner: {
      avatar: string | null;
    };
  } | null;
}

export interface EarningsOverviewQueryResult {
  partner: EarningsApprovedPartnerRecord | null;
  totalPromos: number;
  chargedPromos: number;
  pendingWithdrawals: number;
}

export type WithdrawalAccountPartnerRecord = EarningsApprovedPartnerRecord;

export interface PartnerBeanLogsCursor {
  createdAt: Date;
  id: number;
}

export interface PartnerBeanLogsQueryInput {
  storeId: number;
  typeFilter: PulseEarningsLogTypeValue;
  cursor?: PartnerBeanLogsCursor;
  limit?: number;
}

const EARNINGS_PARTNER_SELECT = {
  id: true,
  status: true,
  name: true,
  phone: true,
  beanBalance: true,
  totalEarnedBeans: true,
  totalWithdrawnBeans: true,
  joinedAt: true,
  paymentAccountType: true,
  paymentAccountNo: true,
  paymentAccountName: true,
  store: {
    select: {
      owner: {
        select: {
          avatar: true,
        },
      },
    },
  },
} satisfies Prisma.StorePartnerSelect;

const PARTNER_BEAN_LOG_SELECT = {
  id: true,
  source: true,
  changeAmount: true,
  description: true,
  relatedPromoRecordId: true,
  relatedUser: true,
  createdAt: true,
} satisfies Prisma.StorePartnerBeanLogSelect;

/** 已通过审核的合伙人快照（门店维度只看最新一条）。 */
async function findApprovedPartner(
  prisma: PrismaService,
  storeId: number,
): Promise<EarningsApprovedPartnerRecord | null> {
  return prisma.storePartner.findFirst({
    where: { storeId, deletedAt: null, status: 'approved' },
    select: EARNINGS_PARTNER_SELECT,
    orderBy: [{ reviewedAt: 'desc' }, { joinedAt: 'desc' }, { id: 'desc' }],
  }) as Promise<EarningsApprovedPartnerRecord | null>;
}

/**
 * 收益概览数据。
 *
 * 推广人数用 groupBy(hasCharged) 聚合，不再把整店推广记录拉回内存。
 * 仅需合伙人快照的路径（如流水列表）应改用 {@link queryEarningsPartner}。
 */
export async function queryEarningsOverviewData(
  prisma: PrismaService,
  storeId: number,
): Promise<EarningsOverviewQueryResult> {
  const [partner, promoCounts, pendingWithdrawals] = await Promise.all([
    findApprovedPartner(prisma, storeId),
    prisma.storeMembershipPromoRecord.groupBy({
      by: ['hasCharged'],
      where: { storeId },
      _count: { _all: true },
    }),
    prisma.partnerWithdrawal.count({
      where: {
        storeId,
        status: {
          in: [
            PartnerWithdrawalStatus.pending,
            PartnerWithdrawalStatus.approved,
          ],
        },
      },
    }),
  ]);

  let totalPromos = 0;
  let chargedPromos = 0;
  for (const row of promoCounts) {
    totalPromos += row._count._all;
    if (row.hasCharged) {
      chargedPromos += row._count._all;
    }
  }

  return {
    partner,
    totalPromos,
    chargedPromos,
    pendingWithdrawals,
  };
}

/** 轻量版：只取合伙人快照，不扫推广记录与提现计数。 */
export async function queryEarningsPartner(
  prisma: PrismaService,
  storeId: number,
): Promise<EarningsApprovedPartnerRecord | null> {
  return findApprovedPartner(prisma, storeId);
}

export async function queryPartnerBeanLogs(
  prisma: PrismaService,
  input: PartnerBeanLogsQueryInput,
): Promise<PartnerBeanLogRecord[]> {
  return prisma.storePartnerBeanLog.findMany({
    where: buildPartnerBeanLogsWhere(input),
    select: PARTNER_BEAN_LOG_SELECT,
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    ...(input.limit !== undefined ? { take: input.limit + 1 } : {}),
  }) as Promise<PartnerBeanLogRecord[]>;
}

function buildPartnerBeanLogsWhere(
  input: PartnerBeanLogsQueryInput,
): Prisma.StorePartnerBeanLogWhereInput {
  return {
    storeId: input.storeId,
    ...buildPartnerBeanLogsTypeWhere(input.typeFilter),
    ...(input.cursor
      ? {
          OR: [
            { createdAt: { lt: input.cursor.createdAt } },
            {
              createdAt: input.cursor.createdAt,
              id: { lt: input.cursor.id },
            },
          ],
        }
      : {}),
  };
}

function buildPartnerBeanLogsTypeWhere(
  typeFilter: PulseEarningsLogTypeValue,
): Prisma.StorePartnerBeanLogWhereInput {
  switch (typeFilter) {
    case 'earn':
      return {
        source: { not: 'withdrawal' },
        changeAmount: { gte: 0 },
      };
    case 'spend':
      return {
        source: { not: 'withdrawal' },
        changeAmount: { lt: 0 },
      };
    case 'withdraw':
      return { source: 'withdrawal' };
    case 'all':
    default:
      return {};
  }
}

export async function queryWithdrawalAccountPartner(
  prisma: PrismaService,
  storeId: number,
): Promise<WithdrawalAccountPartnerRecord | null> {
  return prisma.storePartner.findFirst({
    where: { storeId, status: 'approved' },
    select: EARNINGS_PARTNER_SELECT,
    orderBy: [{ reviewedAt: 'desc' }, { joinedAt: 'desc' }, { id: 'desc' }],
  }) as Promise<WithdrawalAccountPartnerRecord | null>;
}
