// 邀请冲榜活动纯领域逻辑：按门店聚合结果排序、剔除无效门店、生成脱敏展示名与我的成绩，无 DB 副作用。
import {
  INVITE_RUSH_MOCK_MIN_BASE_FEN,
  INVITE_RUSH_MOCK_TOP3_PROFILES,
  INVITE_RUSH_REWARD_BEANS_BY_RANK,
} from './invite-rush-activity.constants';
import type {
  InviteRushMyStatsDto,
  InviteRushRankingEntryDto,
} from './dto/invite-rush-activity-response.dto';

export interface PromoAmountGroup {
  storeId: number;
  rechargeAmountFen: number;
}

export interface StoreDisplaySource {
  id: number;
  name: string;
  contactName: string | null;
}

export interface BuildInviteRushLeaderboardInput {
  groups: readonly PromoAmountGroup[];
  stores: readonly StoreDisplaySource[];
  currentStoreId: number;
  limit: number;
  /** 是否启用前 3 名 mock 氛围账号（缺省 false，由 service 传入后端开关常量） */
  mockTop3Enabled?: boolean;
}

export interface InviteRushLeaderboardResult {
  entries: InviteRushRankingEntryDto[];
  myStats: InviteRushMyStatsDto;
}

interface RankedStoreRow {
  storeId: number;
  entryId: string;
  rank: number;
  displayName: string;
  rechargeAmountFen: number;
}

/** 按名次取纯利豆奖励；非前 3 名返回 undefined（仅做查表，不做金额运算）。 */
export const getRewardBeansForRank = (rank: number): number | undefined =>
  INVITE_RUSH_REWARD_BEANS_BY_RANK[rank];

/** 联系人姓名脱敏：去除空白后仅保留首字符（支持 Emoji 等代理对字符），其余以 * 代替。 */
export const maskInviteeContactName = (
  contactName: string | null | undefined,
): string => {
  const compact = (contactName ?? '').replace(/\s+/g, '');
  const firstChar = Array.from(compact)[0];
  return firstChar ? `${firstChar}*` : '';
};

/** 生成「店名·张*店」脱敏展示名；无联系人时仅展示门店名本身。 */
export const buildMaskedStoreDisplayName = (
  storeName: string,
  contactName: string | null | undefined,
): string => {
  const cleanName = storeName.trim() || '活动商家';
  const maskedContact = maskInviteeContactName(contactName);
  return maskedContact ? `${cleanName}·${maskedContact}店` : cleanName;
};

/** 名次奖励可选字段组装：null 不使用，非前 3 名直接省略字段。 */
const withRewardField = <T extends object>(
  target: T,
  rank: number,
): T & { rewardBeans?: number } => {
  const rewardBeans = getRewardBeansForRank(rank);
  return rewardBeans === undefined ? target : { ...target, rewardBeans };
};

/** 充值金额降序、同额按 storeId 升序（保证同额多次请求次序完全一致）。 */
const comparePromoGroups = (a: PromoAmountGroup, b: PromoAmountGroup): number =>
  b.rechargeAmountFen - a.rechargeAmountFen || a.storeId - b.storeId;

/** 汇总同名次重复分组（防御性合并，避免异常输入出现重复门店）。 */
const mergeGroupsByStore = (
  groups: readonly PromoAmountGroup[],
): PromoAmountGroup[] => {
  const sumByStore = new Map<number, number>();
  groups.forEach((group) => {
    sumByStore.set(
      group.storeId,
      (sumByStore.get(group.storeId) ?? 0) + group.rechargeAmountFen,
    );
  });
  return Array.from(sumByStore.entries()).map(
    ([storeId, rechargeAmountFen]) => ({
      storeId,
      rechargeAmountFen,
    }),
  );
};

/** 按当前排序结果统一重排连续名次（1..N）。 */
const withSequentialRanks = (rows: RankedStoreRow[]): RankedStoreRow[] =>
  rows.map((row, index) => ({ ...row, rank: index + 1 }));

/**
 * 注入前 3 名 mock 账号：以第 4 名（真实第 1 名）金额为基数（不低于基准下限），按非等距倍率生成目标额，
 * 抹整到元再减去各档独立的整元偏移，得到非整十整百的整数元（如 12,587 / 11,392 / 10,495 元，前端展示 .00），
 * 结果确定不随请求跳动，且严格满足 mock1 > mock2 > mock3 > 第4名。
 */
const applyMockTop3Rows = (realRows: RankedStoreRow[]): RankedStoreRow[] => {
  const fourthAmountFen = realRows[0]?.rechargeAmountFen ?? 0;
  const baseFen = Math.max(fourthAmountFen, INVITE_RUSH_MOCK_MIN_BASE_FEN);
  const mockRows: RankedStoreRow[] = INVITE_RUSH_MOCK_TOP3_PROFILES.map(
    (profile, index) => {
      const targetYuan =
        Math.round((baseFen * profile.ratioPercent) / 10_000) -
        profile.yuanOffset;
      return {
        storeId: profile.storeId,
        entryId: profile.entryId,
        rank: index + 1,
        displayName: profile.displayName,
        rechargeAmountFen: targetYuan * 100,
      };
    },
  );
  return withSequentialRanks([...mockRows, ...realRows]);
};

/** 从我的排名行映射 myStats DTO。 */
const toMyStatsFromRow = (row: RankedStoreRow): InviteRushMyStatsDto =>
  withRewardField(
    {
      isListed: true,
      rank: row.rank,
      displayName: row.displayName,
      rechargeAmountFen: row.rechargeAmountFen,
    },
    row.rank,
  );

/**
 * 组装排行榜与我的成绩：
 * - 仅有效门店（存在且未软删）且充值金额 > 0 的门店进入榜单，剔除后名次连续不跳号
 * - mockTop3Enabled 为 true 时前 3 名固定为 mock 账号，真实门店整体顺延且 myStats 同步重排
 * - entries 截取前 limit 名；myStats 独立取我在合并后榜单中的真实名次，不在前 limit 内也能返回
 */
export const buildInviteRushLeaderboard = (
  input: BuildInviteRushLeaderboardInput,
): InviteRushLeaderboardResult => {
  const { groups, stores, currentStoreId, limit } = input;
  const storeById = new Map(stores.map((store) => [store.id, store]));

  const realRows: RankedStoreRow[] = mergeGroupsByStore(groups)
    .filter(
      (group) => group.rechargeAmountFen > 0 && storeById.has(group.storeId),
    )
    .sort(comparePromoGroups)
    .map((group, index) => {
      const store = storeById.get(group.storeId);
      return {
        storeId: group.storeId,
        entryId: `store-${group.storeId}`,
        rank: index + 1,
        displayName: store
          ? buildMaskedStoreDisplayName(store.name, store.contactName)
          : '活动商家',
        rechargeAmountFen: group.rechargeAmountFen,
      };
    });

  const rankedRows = input.mockTop3Enabled
    ? applyMockTop3Rows(realRows)
    : withSequentialRanks(realRows);

  const entries = rankedRows.slice(0, limit).map((row) =>
    withRewardField(
      {
        id: row.entryId,
        rank: row.rank,
        displayName: row.displayName,
        rechargeAmountFen: row.rechargeAmountFen,
        isCurrentUser: row.storeId === currentStoreId,
      },
      row.rank,
    ),
  );

  const myRow = rankedRows.find((row) => row.storeId === currentStoreId);
  if (myRow) {
    return { entries, myStats: toMyStatsFromRow(myRow) };
  }

  const myStore = storeById.get(currentStoreId);
  const rawMyAmount = groups
    .filter((group) => group.storeId === currentStoreId)
    .reduce((sum, group) => sum + group.rechargeAmountFen, 0);

  return {
    entries,
    myStats: {
      isListed: false,
      rank: 0,
      displayName: myStore
        ? buildMaskedStoreDisplayName(myStore.name, myStore.contactName)
        : '我的门店',
      rechargeAmountFen: Math.max(0, rawMyAmount),
    },
  };
};
