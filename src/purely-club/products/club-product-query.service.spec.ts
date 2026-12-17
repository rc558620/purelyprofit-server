// C 端商品查询层回归：门店业态作用域（usage/type）必须进入 SQL 过滤与缓存 key，过滤在分页之前。
import type { PrismaService } from '../../prisma/prisma.service';
import type { ClubProductCacheService } from './club-product-cache.service';
import { ClubProductQueryService } from './club-product-query.service';

describe('ClubProductQueryService 目录作用域', () => {
  const prisma = {
    marketingProduct: {
      findMany: jest.fn(),
      findFirst: jest.fn(),
    },
  };
  const cache = {
    buildListCacheKey: jest.fn(),
    readList: jest.fn(),
    writeList: jest.fn(),
    buildDetailCacheKey: jest.fn(),
    readDetailEntry: jest.fn(),
    writeDetailHit: jest.fn(),
    writeDetailAbsent: jest.fn(),
  };

  let service: ClubProductQueryService;

  beforeEach(() => {
    jest.clearAllMocks();
    cache.buildListCacheKey.mockImplementation(
      (params: {
        storeId: number;
        usage?: string;
        type?: string;
        take?: number;
      }) =>
        Promise.resolve(
          `list:${params.storeId}:${params.usage ?? 'all'}:${params.type ?? 'all'}:${params.take ?? 0}`,
        ),
    );
    cache.readList.mockResolvedValue(null);
    cache.buildDetailCacheKey.mockImplementation(
      (storeId: number, productId: number, scope?: string) =>
        Promise.resolve(`detail:${storeId}:${productId}:${scope ?? 'all'}`),
    );
    cache.readDetailEntry.mockResolvedValue(undefined);
    prisma.marketingProduct.findMany.mockResolvedValue([]);
    prisma.marketingProduct.findFirst.mockResolvedValue(null);
    service = new ClubProductQueryService(
      prisma as unknown as PrismaService,
      cache as unknown as ClubProductCacheService,
    );
  });

  it('餐饮列表：usage=scan_ordering + type=voucher 进入查询 where 与缓存 key', async () => {
    await service.listActiveByStore({
      storeId: 11,
      usage: 'scan_ordering',
      type: 'voucher',
      take: 7,
      cursor: 30,
      keyword: '套餐',
    });

    expect(prisma.marketingProduct.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          storeId: 11,
          isActive: true,
          usage: 'scan_ordering',
          type: 'voucher',
          id: { lt: 30 },
          name: { contains: '套餐' },
        }),
        take: 7,
      }),
    );
  });

  it('无关键词时缓存 key 区分 usage/type，命中缓存不再回源', async () => {
    const cachedRows = [{ id: 1 }];
    cache.readList.mockResolvedValue(cachedRows);

    const rows = await service.listActiveByStore({
      storeId: 11,
      usage: 'scan_ordering',
      type: 'voucher',
      take: 6,
    });

    expect(rows).toEqual(cachedRows);
    expect(cache.buildListCacheKey).toHaveBeenCalledWith(
      expect.objectContaining({
        storeId: 11,
        usage: 'scan_ordering',
        type: 'voucher',
        take: 6,
      }),
    );
    expect(prisma.marketingProduct.findMany).not.toHaveBeenCalled();
  });

  it('非餐饮列表：usage=space 且不限制 type（服务商品与空间券均可见）', async () => {
    await service.listActiveByStore({ storeId: 11, usage: 'space', take: 6 });

    const args = prisma.marketingProduct.findMany.mock.calls[0][0] as {
      where: Record<string, unknown>;
    };
    expect(args.where.usage).toBe('space');
    expect(args.where).not.toHaveProperty('type');
  });

  it('详情查询：where 与缓存 key 都带业态作用域，跨目录商品按不存在返回', async () => {
    const result = await service.getActiveDetailByStore(11, 99, {
      usage: 'scan_ordering',
      type: 'voucher',
    });

    expect(result).toBeNull();
    expect(cache.buildDetailCacheKey).toHaveBeenCalledWith(
      11,
      99,
      'usage:scan_ordering:type:voucher',
    );
    expect(prisma.marketingProduct.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: 99,
          storeId: 11,
          isActive: true,
          usage: 'scan_ordering',
          type: 'voucher',
        }),
      }),
    );
  });
});
