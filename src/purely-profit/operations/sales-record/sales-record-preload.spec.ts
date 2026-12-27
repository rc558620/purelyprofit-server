import { Money } from '../../../shared/money.utils';
import { SalesRecordWriteService } from './sales-record-write.service';
import type { PrismaService } from '../../../prisma/prisma.service';
import { SalesRecordItemPreparationService } from './sales-record-item-preparation.service';
import type { SpaceSettlementSaleOrderPreload } from './sales-record-item-preparation.service';
import { mapCatalogProductRows } from './sales-record-item-preparation.mapper';
import type { CreateSalesRecordDto } from './dto/sales-record.dto';

const makeCatalogRow = (
  id: number,
  overrides: Record<string, unknown> = {},
) => ({
  id,
  name: `商品${id}`,
  category: '饮品',
  code: `P${id}`,
  price: 2000,
  profit: 1200,
  costPrice: 800,
  stock: 50,
  isActive: true,
  image: null,
  scanOrderingMenuProducts: [],
  ...overrides,
});

const makePreload = (
  rows: ReturnType<typeof makeCatalogRow>[],
  queriedIds: number[],
  operator: Partial<SpaceSettlementSaleOrderPreload> = {},
): SpaceSettlementSaleOrderPreload => ({
  catalogProductMap: mapCatalogProductRows(
    rows as unknown as Parameters<typeof mapCatalogProductRows>[0],
  ),
  catalogQueriedIds: new Set(queriedIds),
  operatorStaffId: 8,
  operatorName: '预读操作员',
  operatorStaff: null,
  ...operator,
});

const dto = (productIds: string[]): CreateSalesRecordDto => ({
  storeId: 18,
  paymentMethod: 'cash',
  calcMode: 'business',
  date: 1780000000000,
  items: productIds.map((productId) => ({
    productId,
    productName: '会话商品名',
    categoryName: '会话分类',
    salePrice: 19.5,
    profit: 9.5,
    quantity: 1,
  })),
});

const options = {
  preserveCallerPrices: true,
  skipInventoryValidationAndDeduction: true,
};

describe('销售建单 spaceSettlementPreload 可选预读分支', () => {
  it('预读目录覆盖全部商品 ID 时不查库，并按 preserveCallerPrices 保留调用方价格', async () => {
    const prisma = { product: { findMany: jest.fn() } };
    const service = new SalesRecordItemPreparationService(
      prisma as unknown as PrismaService,
    );
    const preload = makePreload([makeCatalogRow(201)], [201]);

    const items = await service.prepareItems(18, dto(['201']), {
      ...options,
      spaceSettlementPreload: preload,
    });

    expect(prisma.product.findMany).not.toHaveBeenCalled();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      productId: 201,
      productName: '商品201',
      categoryName: '饮品',
      quantity: 1,
    });
    expect(items[0].salePrice.toDbCents()).toBe(1950);
    expect(items[0].profit.toDbCents()).toBe(950);
  });

  it('事务内重建后出现预读未覆盖的新商品 ID 时，回退原目录查询并使用新商品目录', async () => {
    const freshRow = makeCatalogRow(202, {
      name: '新加商品',
      category: '小食',
    });
    const prisma = {
      product: {
        findMany: jest.fn().mockResolvedValue([
          {
            ...freshRow,
            scanOrderingMenuProducts: [],
          },
        ]),
      },
    };
    const service = new SalesRecordItemPreparationService(
      prisma as unknown as PrismaService,
    );
    const preload = makePreload([makeCatalogRow(201)], [201]);

    const items = await service.prepareItems(18, dto(['202']), {
      ...options,
      spaceSettlementPreload: preload,
    });

    expect(prisma.product.findMany).toHaveBeenCalledTimes(1);
    expect(items[0].productId).toBe(202);
    expect(items[0].productName).toBe('新加商品');
    expect(items[0].categoryName).toBe('小食');
  });

  it('非数值 systemProductId 不需要目录预读覆盖，直接使用预读空 Map 不查库', async () => {
    const prisma = { product: { findMany: jest.fn() } };
    const service = new SalesRecordItemPreparationService(
      prisma as unknown as PrismaService,
    );
    const preload = makePreload([], []);

    const items = await service.prepareItems(18, dto(['SYS_TIME_BILLING']), {
      ...options,
      spaceSettlementPreload: preload,
    });

    expect(prisma.product.findMany).not.toHaveBeenCalled();
    expect(items[0].productId).toBeNull();
    expect(items[0].systemProductId).toBe('SYS_TIME_BILLING');
    expect(Money.fromInputYuan(19.5).equals(items[0].salePrice)).toBe(true);
  });
});

describe('SalesRecordWriteService 操作员姓名预读命中与回退', () => {
  const buildWriteService = (resolvedStaffId: number | null) => {
    const prisma = {
      staff: { findUnique: jest.fn().mockResolvedValue({ name: '库中姓名' }) },
    };
    const createRecord = jest.fn().mockResolvedValue({ id: '1' });
    const itemPrep = { prepareItems: jest.fn().mockResolvedValue([]) };
    const service = new SalesRecordWriteService(
      prisma as unknown as PrismaService,
      {} as never,
      {
        resolveSingleStoreId: jest.fn().mockResolvedValue(18),
        findOperatorStaffIdForStore: jest
          .fn()
          .mockResolvedValue(resolvedStaffId),
      } as never,
      {} as never,
      itemPrep as never,
      { createRecord } as never,
      {} as never,
      { normalizeKey: () => null } as never,
    );
    return { service, prisma, createRecord };
  };

  it('预读 operatorStaffId 与实际解析一致时不查 staffs 表，直接透传预读姓名', async () => {
    const { service, prisma, createRecord } = buildWriteService(8);
    const preload = makePreload([], [], { operatorName: '预读姓名' });
    await service.create(
      { id: 1, currentMembership: { storeId: 18 } } as never,
      dto([]),
      {
        ...options,
        transactionClient: {} as never,
        spaceSettlementPreload: preload,
      },
    );
    expect(prisma.staff.findUnique).not.toHaveBeenCalled();
    expect(createRecord).toHaveBeenCalledWith(
      expect.objectContaining({ operatorNameSnapshot: '预读姓名' }),
    );
  });

  it('预读 operatorStaffId 与实际解析不一致时回退 staffs 表查询', async () => {
    const { service, prisma, createRecord } = buildWriteService(9);
    const preload = makePreload([], [], { operatorName: '预读姓名' });
    await service.create(
      { id: 1, currentMembership: { storeId: 18 } } as never,
      dto([]),
      {
        ...options,
        transactionClient: {} as never,
        spaceSettlementPreload: preload,
      },
    );
    expect(prisma.staff.findUnique).toHaveBeenCalledTimes(1);
    expect(createRecord).toHaveBeenCalledWith(
      expect.objectContaining({ operatorNameSnapshot: '库中姓名' }),
    );
  });
});
