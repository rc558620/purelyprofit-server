import type {
  PulseMemberFilterLevelValue,
  PulseMemberFilterStatusValue,
} from './dto/pulse-membership-admin-members.constants';

/** 单页行（列名与 SQL 别名一一对应） */
export interface PulseAdminMemberPageRow {
  storeId: number;
  storeName: string;
  contactPhone: string | null;
  createdAt: Date;
  updatedAt: Date;
  ownerEmail: string;
  ownerName: string | null;
  ownerRealName: string | null;
  ownerAvatar: string | null;
  ownerWechatPhone: string | null;
  ownerLastActiveAt: Date | null;
  profileStoreId: number | null;
  currentPlanId: string | null;
  previousPlanId: string | null;
  startsAt: Date | null;
  expiresAt: Date | null;
  totalPoints: number | null;
  availablePoints: number | null;
  subAccountQuota: number | null;
  pulseSubAccountQuota: number | null;
  partnerId: number | null;
  partnerStatus: string | null;
  beanBalance: number | null;
  totalEarnedBeans: number | null;
  totalWithdrawnBeans: number | null;
  banReason: string | null;
  rechargeCount: number | null;
  rechargedAmountFen: number | null;
  lastRechargedAt: Date | null;
  /** 续费价是否被调整过（EXISTS 子查询直接在库内判定，消除额外往返） */
  renewalPriceAdjusted: boolean;
  totalCount: bigint | number;
}

/** 统计概览（与分页无关，按同一筛选条件对完整结果集计算） */
export interface PulseAdminMemberListStatsRow {
  totalCount: bigint | number;
  activeCount: bigint | number;
  inactiveCount: bigint | number;
  bannedCount: bigint | number;
  partnerCount: bigint | number;
}

export interface PulseAdminMemberPageFilters {
  /** 可见门店：开发者视角传 null（全平台，按测试门店排除） */
  storeIds: number[] | null;
  /** 开发者测试门店 owner 邮箱（小写）；storeIds 为 null 时生效 */
  excludedOwnerEmails: string[];
  keyword?: string;
  status?: PulseMemberFilterStatusValue;
  level?: PulseMemberFilterLevelValue;
  expiry?: string;
  partner?: boolean;
  sortBy?: 'default' | 'revenue' | 'memberCount';
  sortOrder?: 'asc' | 'desc';
}
