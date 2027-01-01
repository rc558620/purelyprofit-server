// 邀请冲榜争霸赛活动后端常量：活动时间窗口、奖励档位与榜单条数上限集中管理。
export const INVITE_RUSH_TIMEZONE = 'Asia/Shanghai';

// 暂定活动起始 2026-12-31 00:00:00（Asia/Shanghai），后续改排期只改此处与详情页时间常量。
export const INVITE_RUSH_START_AT_MS = Date.parse('2026-12-31T00:00:00+08:00');

// 暂定 3 月 1 日结束（含 2027-03-01 23:59:59.999，Asia/Shanghai），后续可改。
export const INVITE_RUSH_END_AT_MS = Date.parse('2027-03-01T23:59:59+08:00');

// SQL 使用左闭右开区间 [startAt, endAtExclusive)，避免 23:59:59.001~.999 毫秒落单漏统计。
export const INVITE_RUSH_END_AT_EXCLUSIVE_MS = INVITE_RUSH_END_AT_MS + 1000;

export const INVITE_RUSH_DEFAULT_LIMIT = 50;
export const INVITE_RUSH_MAX_LIMIT = 100;

/** 前 3 名纯利豆奖励档位（后端权威配置，奖励发放与展示共用此来源）。 */
export const INVITE_RUSH_REWARD_BEANS_BY_RANK: Readonly<
  Record<number, number>
> = {
  1: 3000,
  2: 2000,
  3: 1000,
};

/**
 * 冲榜前 3 名 mock 氛围账号代码开关（改后重启后端生效，仅影响排行接口展示、不改真实数据）：
 * - true：前 3 名固定为下方 mock 账号，真实最高成绩门店排第 4 名；
 * - false：完全恢复真实门店榜单。
 */
export const INVITE_RUSH_MOCK_TOP3_ENABLED = false;

/** 计算 mock 金额时的基准金额下限（分）：第 4 名金额极低/为 0 时，按 2,000 元基准生成，避免头部全是几毛钱零头。 */
export const INVITE_RUSH_MOCK_MIN_BASE_FEN = 200_000;

/**
 * mock 前 3 名固定展示资料（storeId 用负数与真实门店隔离，entryId 独立不与 store-{id} 冲突）。
 * - ratioPercent：相对基准金额的倍率（126% / 114% / 105%，非等距差距，最高约高第 4 名 26%）；
 * - yuanOffset：抹整到元后再减去的整元偏移，使金额为整数元（展示 .00）但不落在整十/整百上。
 */
export const INVITE_RUSH_MOCK_TOP3_PROFILES = [
  {
    storeId: -1,
    entryId: 'invite-rush-mock-1',
    displayName: '云味坊餐饮·林*店',
    ratioPercent: 126,
    yuanOffset: 13,
  },
  {
    storeId: -2,
    entryId: 'invite-rush-mock-2',
    displayName: '禾木鲜生·周*店',
    ratioPercent: 114,
    yuanOffset: 8,
  },
  {
    storeId: -3,
    entryId: 'invite-rush-mock-3',
    displayName: '拾光烘焙·许*店',
    ratioPercent: 105,
    yuanOffset: 5,
  },
] as const;
