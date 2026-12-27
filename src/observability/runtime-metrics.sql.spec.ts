import {
  getRuntimeMetricsSnapshot,
  recordSqlQuery,
  resetRuntimeMetrics,
} from './runtime-metrics';
import { resolveOperation } from './runtime-metrics.state';

describe('SQL 运行指标热路径', () => {
  beforeEach(() => {
    resetRuntimeMetrics();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('resolveOperation', () => {
    it.each([
      ['SELECT * FROM "orders" WHERE id = $1', 'SELECT'],
      ['  \n\t  insert INTO "orders" VALUES ($1)', 'INSERT'],
      ['\r\n\tWITH cte AS (SELECT 1) SELECT * FROM cte', 'WITH'],
      ['update "orders" SET total = $1', 'UPDATE'],
      ['delete FROM "orders"', 'DELETE'],
    ])('解析首词并转为大写: %s', (query, expected) => {
      expect(resolveOperation(query)).toBe(expected);
    });

    it.each(['', '   \n\t  ', '123 invalid', '-- comment\nSELECT 1'])(
      '空串、纯空白或无英文字母前缀返回 unknown: %p',
      (query) => {
        expect(resolveOperation(query)).toBe('unknown');
      },
    );
  });

  it('非慢查询只累加计数与分组指标，不生成 ISO 时间或预览字符串', () => {
    const toISOStringSpy = jest.spyOn(Date.prototype, 'toISOString');

    recordSqlQuery({
      query: 'SELECT  id  FROM "orders" WHERE store_id = $1',
      durationMs: 12,
      slowThresholdMs: 80,
    });
    recordSqlQuery({
      query: '  select 1  ',
      durationMs: 20,
      slowThresholdMs: 80,
    });

    expect(toISOStringSpy).not.toHaveBeenCalled();
    const { sql } = getRuntimeMetricsSnapshot();
    expect(sql.totalQueries).toBe(2);
    expect(sql.avgDurationMs).toBe(16);
    expect(sql.maxDurationMs).toBe(20);
    expect(sql.slowQueries).toBe(0);
    expect(sql.recentSlowQueries).toEqual([]);
    expect(sql.byOperation).toEqual([
      expect.objectContaining({ operation: 'SELECT', totalQueries: 2 }),
    ]);
  });

  it('慢查询生成不超过 240 字符的单行预览并保留完整计数', () => {
    recordSqlQuery({
      query: '  SELECT *\n FROM "orders"\t WHERE id = $1  ',
      durationMs: 125.678,
      slowThresholdMs: 80,
    });
    const longSql = `SELECT '${'abc\\n'.repeat(4000)}' FROM "sale_order_items"`;
    recordSqlQuery({
      query: longSql,
      durationMs: 300,
      slowThresholdMs: 80,
    });

    const { sql } = getRuntimeMetricsSnapshot();
    expect(sql.totalQueries).toBe(2);
    expect(sql.slowQueries).toBe(2);
    expect(sql.maxDurationMs).toBe(300);
    expect(sql.recentSlowQueries).toHaveLength(2);
    const [longItem, shortItem] = sql.recentSlowQueries;
    expect(shortItem).toMatchObject({
      operation: 'SELECT',
      durationMs: 125.68,
      target: 'postgres',
      queryPreview: 'SELECT * FROM "orders" WHERE id = $1',
    });
    expect(shortItem.capturedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(longItem.operation).toBe('SELECT');
    expect(longItem.queryPreview.length).toBeLessThanOrEqual(240);
    expect(longItem.queryPreview).not.toContain('\n');
  });
});
