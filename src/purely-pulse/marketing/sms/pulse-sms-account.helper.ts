// Pulse / 群发短信账户读模型辅助
//
// 门店 / 账户的查询字段、门店身份 → 列表行 DTO 的展示口径。
//
// 关键词匹配与余额健康度过滤已下推到 `pulse-sms-accounts.query.ts`（join SQL），
// 这里不再保留一份 JS 过滤实现，避免同一条口径出现两个事实来源。
// 独立成文件的原因：这部分与余额写链路（Serializable 事务 / 钱包流水）没有共享
// 状态，混在同一个 service 里既会顶过 400 行阈值，也让两条链路难以分别演进。
import {
  resolveAdminMemberDisplayName,
  resolveAdminMemberPhone,
} from '../../membership/membership-admin-query.helper';
import type { PulseAdminStoreIdentityRecord } from '../../membership/membership.types';
import type {
  PulseAdminSmsAccountDto,
  PulseAdminSmsAccountsResponseDto,
} from './dto/pulse-sms.response.dto';

/** 短信账户列表行所需的最小门店记录：主账号身份 */
export interface PulseSmsStoreRecord extends PulseAdminStoreIdentityRecord {
  id: number;
}

/** 门店 + 主账号身份的查询字段（与会员列表口径保持一致） */
export const SMS_STORE_SELECT = {
  id: true,
  name: true,
  contactPhone: true,
  owner: {
    select: {
      email: true,
      name: true,
      realName: true,
      avatar: true,
      wechatPhone: true,
      lastActiveAt: true,
    },
  },
} as const;

/** 短信账户查询字段 */
export const SMS_ACCOUNT_SELECT = {
  storeId: true,
  balanceFen: true,
  totalRechargedFen: true,
  totalConsumedFen: true,
  sentSmsCount: true,
  updatedAt: true,
} as const;

/** 短信账户行快照：与 SMS_ACCOUNT_SELECT 一一对应，服务内部流转的完整形态 */
export interface PulseSmsAccountRow {
  storeId: number;
  balanceFen: number;
  totalRechargedFen: number;
  totalConsumedFen: number;
  sentSmsCount: number;
  updatedAt: Date;
}

/** 门店 + 账户快照 → 列表行 DTO；门店没有账户行时按零余额返回 */
export const buildSmsAccountDto = (
  store: PulseSmsStoreRecord,
  account: PulseSmsAccountRow | undefined,
  warningThresholdFen: number,
): PulseAdminSmsAccountDto => {
  return {
    storeId: String(store.id),
    storeName: store.name,
    ownerName: resolveAdminMemberDisplayName(store),
    ownerPhone: resolveAdminMemberPhone(store),
    ownerAvatarUrl: store.owner.avatar ?? '',
    balanceFen: account?.balanceFen ?? 0,
    totalRechargedFen: account?.totalRechargedFen ?? 0,
    totalConsumedFen: account?.totalConsumedFen ?? 0,
    sentSmsCount: account?.sentSmsCount ?? 0,
    warningThresholdFen,
    updatedAt: account?.updatedAt?.getTime() ?? null,
  };
};

/** 无可访问门店时的空分页结果（统计归零，结构与正常分页一致） */
export const buildEmptySmsAccountsPage = (
  page: number,
  pageSize: number,
): PulseAdminSmsAccountsResponseDto => {
  return {
    items: [],
    total: 0,
    page,
    pageSize,
    hasMore: false,
    stats: {
      storeCount: 0,
      totalBalanceFen: 0,
      warningCount: 0,
      exhaustedCount: 0,
    },
  };
};
