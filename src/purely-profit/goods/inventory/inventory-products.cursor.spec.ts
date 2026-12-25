// 库存商品列表游标分页回归：编解码、排序键校验、SQL 条件、双路径响应与 name 内存游标
import { BadRequestException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import type { PrismaService } from '../../../prisma/prisma.service';
import type { CommerceAccessService } from '../../commerce/commerce-access.service';
import type { PlatformMembershipAccessService } from '../../member/platform-membership/platform-membership-access.service';
import {
  decodeCursor,
  encodeCursor,
} from '../../../shared/cursor-pagination.utils';
import {
  buildInventoryProductCursorSql,
  decodeInventoryProductCursor,
  encodeInventoryProductCursor,
  filterInventoryProductsAfterCursor,
} from './inventory-products.cursor';
import { InventoryReadService } from './inventory-read.service';

const user = {} as AuthenticatedUser;

const productRow = (id: number, stock: number, name = `商品${id}`) => ({
  id,
  name,
  category: '饮品',
  code: `P${id}`,
  price: 500,
  profit: 150,
  costPrice: 350,
  unit: '瓶',
  stock,
  alertThreshold: 10,
  image: null,
  createdAt: new Date('2026-05-14T09:00:00.000Z'),
  updatedAt: new Date('2026-05-14T10:00:00.000Z'),
});

describe('inventory-products.cursor 纯函数', () => {
  it('各排序方式编码后可原样解码并携带 sortBy', () => {
    const row = { id: 7, name: '可乐', stock: 0, alertThreshold: 10 };

    expect(
      decodeInventoryProductCursor(
        encodeInventoryProductCursor(row, 'alert'),
        'alert',
      ),
    ).toEqual({ sortBy: 'alert', level: 0, stock: 0, id: 7 });

    expect(
      decodeInventoryProductCursor(
        encodeInventoryProductCursor({ ...row, stock: 5 }, 'stock_asc'),
        'stock_asc',
      ),
    ).toEqual({ sortBy: 'stock_asc', stock: 5, id: 7 });

    expect(
      decodeInventoryProductCursor(
        encodeInventoryProductCursor({ ...row, stock: 5 }, 'stock_desc'),
        'stock_desc',
      ),
    ).toEqual({ sortBy: 'stock_desc', stock: 5, id: 7 });

    expect(
      decodeInventoryProductCursor(
        encodeInventoryProductCursor(row, 'name'),
        'name',
      ),
    ).toEqual({ sortBy: 'name', name: '可乐', id: 7 });
  });

  it('游标与当前排序方式不匹配时抛 400', () => {
    const cursor = encodeInventoryProductCursor(
      { id: 7, name: '可乐', stock: 5, alertThreshold: 10 },
      'stock_asc',
    );

    expect(() => decodeInventoryProductCursor(cursor, 'alert')).toThrow(
      BadRequestException,
    );
  });

  it('格式非法或 key 类型错误的游标抛 400', () => {
    expect(() => decodeInventoryProductCursor('v1:broken', 'alert')).toThrow(
      BadRequestException,
    );

    const wrongKeys = encodeCursor({ keys: ['alert', 'x', 5], id: 3 });
    expect(() => decodeInventoryProductCursor(wrongKeys, 'alert')).toThrow(
      BadRequestException,
    );
  });

  it('alert 游标 SQL 按「分级 → 库存 → id」逐级比较', () => {
    const sql = buildInventoryProductCursorSql({
      sortBy: 'alert',
      level: 1,
      stock: 8,
      id: 12,
    });
    const text = `${sql.sql} ${sql.values
      .filter(
        (value): value is { sql: string } =>
          typeof value === 'object' && value !== null && 'sql' in value,
      )
      .map((value) => value.sql)
      .join(' ')}`;

    expect(text).toContain('CASE');
    expect(text).toContain('WHEN stock <= alert_threshold THEN 1');
    expect(text).toContain('stock >');
    expect(text).toContain('id >');
  });

  it('name 内存游标只保留严格排在游标之后的行（同名按 id 递增）', () => {
    const rows = [
      { id: 1, name: '苹果' },
      { id: 2, name: '苹果' },
      { id: 3, name: '香蕉' },
    ];

    expect(
      filterInventoryProductsAfterCursor(rows, {
        sortBy: 'name',
        name: '苹果',
        id: 1,
      }),
    ).toEqual([
      { id: 2, name: '苹果' },
      { id: 3, name: '香蕉' },
    ]);
  });
});

describe('InventoryReadService.listProducts 游标分页', () => {
  const buildService = () => {
    const queryRaw = jest.fn();
    const productFindMany = jest.fn();
    const configService = {
      get: jest.fn((key: string) => {
        if (key === 'app.defaultPageSize') return 20;
        if (key === 'app.maxPageSize') return 100;
        return undefined;
      }),
    };
    const commerceAccess = {
      resolveViewStoreId: jest.fn().mockResolvedValue(18),
    };
    const service = new InventoryReadService(
      {
        $queryRaw: queryRaw,
        product: { findMany: productFindMany },
      } as unknown as PrismaService,
      configService as unknown as ConfigService,
      commerceAccess as unknown as CommerceAccessService,
      {} as unknown as PlatformMembershipAccessService,
    );

    return { service, queryRaw, productFindMany };
  };

  it('游标路径：探测行被截断，返回 nextCursor 与全量 total', async () => {
    const { service, queryRaw } = buildService();
    queryRaw
      .mockResolvedValueOnce([productRow(4, 0), productRow(5, 2)])
      .mockResolvedValueOnce([{ total: 12 }]);

    const result = await service.listProducts(user, {
      pageSize: 1,
      cursor: encodeInventoryProductCursor(
        { id: 9, name: '可乐', stock: 1, alertThreshold: 10 },
        'alert',
      ),
    });

    expect(queryRaw).toHaveBeenCalledTimes(2);
    expect(result.items.map((item) => item.id)).toEqual(['4']);
    expect(result.meta.total).toBe(12);
    expect(result.hasMore).toBe(true);
    expect(decodeCursor(result.nextCursor)?.id).toBe(4);
  });

  it('offset 兼容路径：hasMore 由 total 推导并产出 nextCursor', async () => {
    const { service, queryRaw } = buildService();
    queryRaw.mockResolvedValueOnce([{ ...productRow(9, 3), totalCount: 12 }]);

    const result = await service.listProducts(user, {
      page: 2,
      pageSize: 10,
    });

    expect(result.meta).toEqual({
      page: 2,
      pageSize: 10,
      total: 12,
      totalPages: 2,
    });
    // 10 + 1 < 12
    expect(result.hasMore).toBe(true);
    expect(decodeCursor(result.nextCursor)?.id).toBe(9);
  });

  it('非法 cursor 抛 400，且不查库', async () => {
    const { service, queryRaw } = buildService();

    await expect(
      service.listProducts(user, { cursor: 'v1:broken' }),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(queryRaw).not.toHaveBeenCalled();
  });

  it('name 排序游标路径：按拼音序 + id 去重衔接，total 仍是全量口径', async () => {
    const { service, productFindMany } = buildService();
    productFindMany.mockResolvedValue([
      productRow(1, 5, '苹果'),
      productRow(2, 5, '苹果'),
      productRow(3, 5, '香蕉'),
    ]);

    const result = await service.listProducts(user, {
      sortBy: 'name',
      pageSize: 1,
      cursor: encodeInventoryProductCursor(
        { id: 1, name: '苹果', stock: 5, alertThreshold: 10 },
        'name',
      ),
    });

    expect(result.items.map((item) => item.id)).toEqual(['2']);
    expect(result.meta.total).toBe(3);
    expect(result.hasMore).toBe(true);
    expect(decodeCursor(result.nextCursor)?.id).toBe(2);
  });
});
