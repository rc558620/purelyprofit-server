import { buildMembershipStatsDateRanges } from './membership-admin-stats.query';

describe('buildMembershipStatsDateRanges', () => {
  it('周起始统一为上海时区周一 00:00（含周日当天）', () => {
    // 上海时间 2026-05-17 12:00（周日），对应的 UTC 瞬间为 2026-05-17T04:00:00Z
    const ranges = buildMembershipStatsDateRanges(
      new Date('2026-05-17T04:00:00.000Z'),
    );

    // 本周一 2026-05-11 00:00 上海 = 2026-05-10T16:00:00Z
    expect(ranges.weekStart.toISOString()).toBe('2026-05-10T16:00:00.000Z');
    // 上周一 2026-05-04 00:00 上海 = 2026-05-03T16:00:00Z
    expect(ranges.prevWeekStart.toISOString()).toBe('2026-05-03T16:00:00.000Z');
  });

  it('周一当天 00:00 周起始即为当天零点', () => {
    // 上海时间 2026-05-11 00:00（周一） = 2026-05-10T16:00:00Z
    const ranges = buildMembershipStatsDateRanges(
      new Date('2026-05-10T16:00:00.000Z'),
    );

    expect(ranges.weekStart.toISOString()).toBe('2026-05-10T16:00:00.000Z');
    expect(ranges.prevWeekStart.toISOString()).toBe('2026-05-03T16:00:00.000Z');
  });
});
