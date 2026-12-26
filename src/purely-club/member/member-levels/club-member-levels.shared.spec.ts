import type { MarketingMemberLevelConfigValue } from '../../../purely-profit/marketing/marketing.utils';
import {
  listActiveLevelSettings,
  pickMatchedClubLevelConfig,
  resolveCurrentClubLevel,
} from './club-member-levels.shared';

const buildLevels = (
  overrides: Partial<
    Record<
      'gold' | 'platinum' | 'diamond',
      Partial<MarketingMemberLevelConfigValue>
    >
  > = {},
): MarketingMemberLevelConfigValue[] =>
  (['gold', 'platinum', 'diamond'] as const).map((id, index) => ({
    id,
    name: id,
    discountRate: 0.9 - index * 0.05,
    discountRatePct: 90 - index * 5,
    spendThreshold: [0, 5000, 10000][index],
    description: '',
    enabled: true,
    updatedAt: 0,
    ...overrides[id],
  }));

describe('club-member-levels.shared 当前等级判定', () => {
  it('生效等级保留所有启用项，并强制包含 gold（充值即享）', () => {
    const levels = buildLevels({
      gold: { enabled: false },
      platinum: { enabled: false },
    });

    expect(listActiveLevelSettings(levels).map((level) => level.id)).toEqual([
      'gold',
      'diamond',
    ]);
  });

  it('未充值（累计充值 <= 0）判为普通会员 regular', () => {
    expect(resolveCurrentClubLevel(0, buildLevels())).toBe('regular');
    expect(resolveCurrentClubLevel(-1, buildLevels())).toBe('regular');
  });

  it('按累计充值命中对应门槛：0~5000 gold / 5000~10000 platinum / >=10000 diamond', () => {
    const levels = buildLevels();

    expect(resolveCurrentClubLevel(0.01, levels)).toBe('gold');
    expect(resolveCurrentClubLevel(4999.99, levels)).toBe('gold');
    expect(resolveCurrentClubLevel(5000, levels)).toBe('platinum');
    expect(resolveCurrentClubLevel(9999.99, levels)).toBe('platinum');
    expect(resolveCurrentClubLevel(10000, levels)).toBe('diamond');
  });

  it('停用的中间等级不参与判定，达标时直接落到更高等级', () => {
    const levels = buildLevels({ platinum: { enabled: false } });

    expect(resolveCurrentClubLevel(6000, levels)).toBe('gold');
    expect(resolveCurrentClubLevel(10000, levels)).toBe('diamond');
  });

  it('门槛顺序被自定义时仍与 C 端倒序匹配规则一致', () => {
    const levels = buildLevels({
      gold: { spendThreshold: 5000 },
      platinum: { spendThreshold: 1000 },
    });

    // 倒序匹配：diamond(10000) 未命中 → platinum(1000) 命中 → 铂金会员
    expect(resolveCurrentClubLevel(6000, levels)).toBe('platinum');
  });

  it('pickMatchedClubLevelConfig 忽略 <=0 的累计消费并返回首个达标配置', () => {
    const configs = [
      { level: 'gold', requiredConsume: 0 },
      { level: 'platinum', requiredConsume: 5000 },
    ];

    expect(pickMatchedClubLevelConfig(0, configs)).toBeUndefined();
    expect(pickMatchedClubLevelConfig(5000, configs)?.level).toBe('platinum');
    expect(pickMatchedClubLevelConfig(100, configs)?.level).toBe('gold');
  });
});
