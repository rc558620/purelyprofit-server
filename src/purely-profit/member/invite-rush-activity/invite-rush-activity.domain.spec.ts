import {
  buildInviteRushLeaderboard,
  buildMaskedStoreDisplayName,
  getRewardBeansForRank,
  maskInviteeContactName,
} from './invite-rush-activity.domain';
import type {
  PromoAmountGroup,
  StoreDisplaySource,
} from './invite-rush-activity.domain';

const STORES: StoreDisplaySource[] = [
  { id: 10, name: '蜀香阁餐饮', contactName: '张志强' },
  { id: 20, name: '鲜果时光', contactName: '李建国' },
  { id: 30, name: '悦己美业', contactName: '周雅琴' },
  { id: 40, name: '茶屿咖啡', contactName: null },
  { id: 50, name: '我的门店', contactName: '陈思远' },
];

describe('invite-rush-activity.domain', () => {
  it('前 3 名纯利豆奖励档位与第 4 名后无奖励映射正确', () => {
    expect(getRewardBeansForRank(1)).toBe(3000);
    expect(getRewardBeansForRank(2)).toBe(2000);
    expect(getRewardBeansForRank(3)).toBe(1000);
    expect(getRewardBeansForRank(4)).toBeUndefined();
  });

  it('联系人脱敏仅保留首字、去空白且不泄露完整姓名', () => {
    expect(maskInviteeContactName('张志强')).toBe('张*');
    expect(maskInviteeContactName(' 李 建国 ')).toBe('李*');
    expect(maskInviteeContactName('🐶旺财')).toBe('🐶*');
    expect(maskInviteeContactName('   ')).toBe('');
    expect(maskInviteeContactName(null)).toBe('');
    expect(buildMaskedStoreDisplayName('蜀香阁餐饮', '张志强')).toBe(
      '蜀香阁餐饮·张*店',
    );
    expect(buildMaskedStoreDisplayName('茶屿咖啡', null)).toBe('茶屿咖啡');
  });

  it('按充值金额降序排名、同额按 storeId 升序，前 3 名返回奖励、其余省略奖励字段', () => {
    const groups: PromoAmountGroup[] = [
      { storeId: 30, rechargeAmountFen: 12800_00 },
      { storeId: 20, rechargeAmountFen: 15200_00 },
      { storeId: 40, rechargeAmountFen: 8000_00 },
      { storeId: 10, rechargeAmountFen: 18600_00 },
      { storeId: 50, rechargeAmountFen: 15200_00 },
    ];
    const result = buildInviteRushLeaderboard({
      groups,
      stores: STORES,
      currentStoreId: 50,
      limit: 10,
    });

    expect(
      result.entries.map((item) => [
        item.rank,
        item.id,
        item.rechargeAmountFen,
      ]),
    ).toEqual([
      [1, 'store-10', 1860000],
      [2, 'store-20', 1520000],
      [3, 'store-50', 1520000],
      [4, 'store-30', 1280000],
      [5, 'store-40', 800000],
    ]);
    expect(result.entries[0]).toMatchObject({
      displayName: '蜀香阁餐饮·张*店',
      rewardBeans: 3000,
      isCurrentUser: false,
    });
    expect(result.entries[2]).toMatchObject({
      isCurrentUser: true,
      rewardBeans: 1000,
    });
    expect(result.entries[3]).not.toHaveProperty('rewardBeans');
  });

  it('剔除金额<=0 或不在有效门店集合（如已软删）的记录后名次连续不跳号，防御重复 group 合并', () => {
    const result = buildInviteRushLeaderboard({
      groups: [
        { storeId: 10, rechargeAmountFen: 5000_00 },
        { storeId: 99, rechargeAmountFen: 99999_00 },
        { storeId: 20, rechargeAmountFen: 0 },
        { storeId: 30, rechargeAmountFen: 3000_00 },
        { storeId: 10, rechargeAmountFen: 2000_00 },
      ],
      stores: STORES.filter((store) => store.id !== 99),
      currentStoreId: 20,
      limit: 10,
    });

    expect(result.entries.map((item) => item.rank)).toEqual([1, 2]);
    expect(result.entries.map((item) => item.id)).toEqual([
      'store-10',
      'store-30',
    ]);
    expect(result.entries[0].rechargeAmountFen).toBe(700000);
    expect(result.myStats).toEqual({
      isListed: false,
      rank: 0,
      displayName: '鲜果时光·李*店',
      rechargeAmountFen: 0,
    });
  });

  it('limit 截取前 N 名但 myStats 超出 limit 时仍返回我的真实名次与奖励字段省略', () => {
    const groups: PromoAmountGroup[] = [
      { storeId: 10, rechargeAmountFen: 10000 },
      { storeId: 20, rechargeAmountFen: 9000 },
      { storeId: 30, rechargeAmountFen: 8000 },
      { storeId: 40, rechargeAmountFen: 7000 },
      { storeId: 50, rechargeAmountFen: 6000 },
    ];
    const result = buildInviteRushLeaderboard({
      groups,
      stores: STORES,
      currentStoreId: 50,
      limit: 3,
    });

    expect(result.entries).toHaveLength(3);
    expect(result.entries.some((item) => item.isCurrentUser)).toBe(false);
    expect(result.myStats).toEqual({
      isListed: true,
      rank: 5,
      displayName: '我的门店·陈*店',
      rechargeAmountFen: 6000,
    });
  });

  it('当前门店不在 stores 或完全无充值记录时 myStats 安全兜底且不泄露信息', () => {
    const result = buildInviteRushLeaderboard({
      groups: [{ storeId: 10, rechargeAmountFen: 5000 }],
      stores: STORES,
      currentStoreId: 777,
      limit: 50,
    });
    expect(result.myStats).toEqual({
      isListed: false,
      rank: 0,
      displayName: '我的门店',
      rechargeAmountFen: 0,
    });
  });

  it('mockTop3Enabled=true 时 mock 固定占前 3 名，第 4 名为真实第 1 且金额温和递增、myStats 同步真实名次', () => {
    const groups: PromoAmountGroup[] = [
      { storeId: 10, rechargeAmountFen: 1_000_000 }, // 10,000 元，真实第 1 → 第 4 名
      { storeId: 20, rechargeAmountFen: 800_000 },
      { storeId: 30, rechargeAmountFen: 500_000 },
    ];
    const result = buildInviteRushLeaderboard({
      groups,
      stores: STORES,
      currentStoreId: 30,
      limit: 10,
      mockTop3Enabled: true,
    });

    expect(result.entries.map((e) => [e.rank, e.rechargeAmountFen])).toEqual([
      [1, 1_258_700], // 12,587.00 元（约高第 4 名 26%）
      [2, 1_139_200], // 11,392.00 元（约高第 4 名 14%）
      [3, 1_049_500], // 10,495.00 元（约高第 4 名 5%）
      [4, 1_000_000], // 真实第 1 顺延到第 4
      [5, 800_000],
      [6, 500_000],
    ]);
    expect(result.entries.slice(0, 3).map((e) => e.rewardBeans)).toEqual([
      3000, 2000, 1000,
    ]);
    expect(result.entries.slice(0, 3).every((e) => !e.isCurrentUser)).toBe(
      true,
    );
    expect(result.entries[3]).toMatchObject({
      id: 'store-10',
      isCurrentUser: false,
    });
    expect(result.entries[3]).not.toHaveProperty('rewardBeans');
    // myStats 与合并后的榜单名次一致，不再与 mock 的第 1 名冲突
    expect(result.myStats).toEqual({
      isListed: true,
      rank: 6,
      displayName: '悦己美业·周*店',
      rechargeAmountFen: 500_000,
    });
  });

  it('mockTop3Enabled=true 且真实榜单为空或第 4 名极小（如 6 分）时，mock 为不整十整百的整数元', () => {
    for (const groups of [
      [],
      [{ storeId: 40, rechargeAmountFen: 6 }], // 0.06 元极小第 4 名
    ]) {
      const result = buildInviteRushLeaderboard({
        groups,
        stores: STORES,
        currentStoreId: 40,
        limit: 10,
        mockTop3Enabled: true,
      });

      expect(result.entries.map((e) => e.rechargeAmountFen)).toEqual([
        250_700,
        227_200,
        209_500,
        ...(groups.length > 0 ? [6] : []),
      ]);
      expect(result.entries.slice(0, 3).map((e) => e.rank)).toEqual([1, 2, 3]);
      // 三档金额均为整元（分位为 0，展示 .00），且元数值不落在整十/整百上
      result.entries.slice(0, 3).forEach((e) => {
        expect(e.rechargeAmountFen % 100).toBe(0);
        expect((e.rechargeAmountFen / 100) % 10).not.toBe(0);
      });
      expect(result.myStats).toMatchObject({
        isListed: groups.length > 0,
        rank: groups.length > 0 ? 4 : 0,
      });
    }
  });

  it('mockTop3Enabled=false 时与默认行为一致，完全输出真实榜单', () => {
    const input = {
      groups: [
        { storeId: 10, rechargeAmountFen: 1_000_000 },
        { storeId: 20, rechargeAmountFen: 800_000 },
      ],
      stores: STORES,
      currentStoreId: 10,
      limit: 10,
    };
    expect(
      buildInviteRushLeaderboard({ ...input, mockTop3Enabled: false }),
    ).toEqual(buildInviteRushLeaderboard(input));
  });
});
