// 营收明细缓存键：地区级联值的集合语义必须与 SQL `IN (...)` 一致，
// 否则同一组地区会因书写顺序 / 重复 / 空格生成多份缓存。
import { buildPulseDashboardRevenueDetailCacheKey } from './pulse.cache-keys';

const buildKey = (regionValues?: string): string =>
  buildPulseDashboardRevenueDetailCacheKey({ period: 'month', regionValues });

describe('buildPulseDashboardRevenueDetailCacheKey', () => {
  it('地区值排序后生成同一个键', () => {
    expect(buildKey('310000,310100')).toBe(buildKey('310100,310000'));
  });

  it('地区值去重与去空格后生成同一个键', () => {
    expect(buildKey('310000, 310100,310000')).toBe(buildKey('310100,310000'));
  });

  it('未传地区值时不带地区片段', () => {
    expect(buildKey()).toBe(
      buildPulseDashboardRevenueDetailCacheKey({ period: 'month' }),
    );
  });
});
