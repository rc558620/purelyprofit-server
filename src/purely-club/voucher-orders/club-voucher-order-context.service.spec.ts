// 团购券下单上下文：顾客档案的定位必须是**本人**。
//
// 这里的断言守的是一条安全边界：释出的手机号可能被他人注册，同一门店也可能
// 存在两条同号顾客档案。一旦 `findFirst` 落到别人头上，`balance`（储值余额）
// 就是能被当场花掉的他人资产。
import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../prisma/prisma.service';
import { ClubOrderPromotionsService } from '../orders/club-order-promotions.service';
import { ClubVoucherOrderContextService } from './club-voucher-order-context.service';
import { ClubVoucherOrderContextInput } from './club-voucher-order-context.service';

describe('ClubVoucherOrderContextService', () => {
  const STORE_ID = 7;
  const MY_USER_ID = 42;
  const MY_PHONE = '13800138000';

  const prismaService = {
    marketingCustomer: { findFirst: jest.fn() },
    marketingProduct: { findFirst: jest.fn() },
    marketingProductPackageVersion: { findFirst: jest.fn() },
    scanOrderingMenuProduct: { findMany: jest.fn() },
    product: { findMany: jest.fn() },
    spaceType: { findMany: jest.fn() },
    space: { findMany: jest.fn() },
  };
  const configService = { get: jest.fn() };

  let service: ClubVoucherOrderContextService;

  beforeAll(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ClubVoucherOrderContextService,
        { provide: PrismaService, useValue: prismaService },
        { provide: ClubOrderPromotionsService, useValue: {} },
        { provide: ConfigService, useValue: configService },
      ],
    }).compile();

    service = module.get(ClubVoucherOrderContextService);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    configService.get.mockReturnValue(true);
  });

  /** resolveOwnCustomer 是私有方法，这里按实现的语义直接驱动它的查询序列 */
  const resolveOwnCustomer = (): Promise<{
    id: number;
    balance: number;
  } | null> =>
    (
      service as unknown as {
        resolveOwnCustomer: (p: {
          storeId: number;
          clubUserId: number;
          phone: string;
        }) => Promise<{ id: number; balance: number } | null>;
      }
    ).resolveOwnCustomer({
      storeId: STORE_ID,
      clubUserId: MY_USER_ID,
      phone: MY_PHONE,
    });

  it('本人档案带 clubUserId 时优先按它命中，不看手机号', async () => {
    prismaService.marketingCustomer.findFirst.mockResolvedValueOnce({
      id: 1,
      balance: 100,
    });

    await expect(resolveOwnCustomer()).resolves.toEqual({
      id: 1,
      balance: 100,
    });

    // 锚点命中即收手，不会再退化到手机号匹配
    expect(prismaService.marketingCustomer.findFirst).toHaveBeenCalledTimes(1);
    expect(prismaService.marketingCustomer.findFirst).toHaveBeenCalledWith({
      where: { storeId: STORE_ID, clubUserId: MY_USER_ID, deletedAt: null },
      select: { id: true, balance: true },
    });
  });

  it('他人占用同一手机号时绝不命中其档案（余额可被直接花掉）', async () => {
    prismaService.marketingCustomer.findFirst
      .mockResolvedValueOnce(null) // 本人 clubUserId 无匹配
      .mockResolvedValueOnce(null); // 手机号 + 无主限定后也无匹配

    await expect(resolveOwnCustomer()).resolves.toBeNull();

    // 关键断言：降级查询必须带 clubUserId: null 限定。
    // 少了它，同门店里属于他人的那条同号档案就会被当作自己的。
    expect(prismaService.marketingCustomer.findFirst).toHaveBeenLastCalledWith({
      where: {
        storeId: STORE_ID,
        phone: MY_PHONE,
        clubUserId: null,
        deletedAt: null,
      },
      select: { id: true, balance: true },
    });
  });

  it('历史无主档案仍可被认领（兼容早期未写 clubUserId 的数据）', async () => {
    prismaService.marketingCustomer.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 9, balance: 50 });

    await expect(resolveOwnCustomer()).resolves.toEqual({
      id: 9,
      balance: 50,
    });
    expect(prismaService.marketingCustomer.findFirst).toHaveBeenCalledTimes(2);
  });

  const buildVoucherContext = (businessMode: 'general' | 'catering') =>
    ({
      user: {
        id: MY_USER_ID,
        phone: MY_PHONE,
      },
      store: { id: STORE_ID, name: '测试门店', businessMode },
    }) as unknown as ClubVoucherOrderContextInput;

  const mockVoucherProduct = (overrides: Record<string, unknown> = {}) => ({
    id: 21,
    name: '双人套餐',
    price: 8800,
    originalPrice: 12800,
    costPrice: null,
    image: null,
    stock: 10,
    personCount: 1,
    validDays: 30,
    type: 'voucher',
    usage: 'scan_ordering',
    packageVersion: 1,
    category: { name: '套餐' },
    ...overrides,
  });

  const mockPackageVersion = () => ({
    id: 5,
    version: 1,
    packageName: '双人套餐',
    rightsDescription: '到店出示券码由店员核销',
    personCount: 2,
    validDays: 7,
    originalAmountFen: 12800,
    items: [
      {
        menuProductId: 12,
        menuProductNameSnapshot: '招牌牛肉面',
        imageUrlSnapshot: 'https://cdn.example.com/beef-noodles.jpg',
        categoryNameSnapshot: '主食',
        quantity: 2,
        basePriceFen: 2200,
        specExtraAmountFen: 200,
        unitPriceFen: 2400,
        lineAmountFen: 4800,
        sortOrder: 0,
        specs: [
          {
            specOptionId: 11,
            specGroupNameSnapshot: '份量',
            specOptionNameSnapshot: '大份',
            extraPriceFen: 200,
            sortOrder: 0,
          },
        ],
      },
    ],
  });

  const mockMenuProduct = () => ({
    id: 12,
    storeId: STORE_ID,
    name: '招牌牛肉面',
    basePrice: 2200,
    isActive: true,
    deletedAt: null,
    category: {
      id: 1,
      storeId: STORE_ID,
      name: '主食',
      isActive: true,
      deletedAt: null,
    },
    specGroups: [
      {
        id: 2,
        name: '份量',
        selectionType: 'single',
        minSelections: 1,
        maxSelections: 1,
        isActive: true,
        sortOrder: 0,
        options: [
          {
            id: 11,
            name: '大份',
            extraPrice: 200,
            isActive: true,
            sortOrder: 0,
          },
        ],
      },
    ],
  });

  it('餐饮门店：冻结套餐版本快照，人数与有效期取快照口径', async () => {
    prismaService.marketingCustomer.findFirst.mockResolvedValue({
      id: 1,
      balance: 0,
    });
    prismaService.marketingProduct.findFirst.mockResolvedValue(
      mockVoucherProduct(),
    );
    prismaService.marketingProductPackageVersion.findFirst.mockResolvedValue(
      mockPackageVersion(),
    );
    prismaService.scanOrderingMenuProduct.findMany.mockResolvedValue([
      mockMenuProduct(),
    ]);

    const context = await service.resolveContext(
      buildVoucherContext('catering'),
      {
        storeId: STORE_ID,
        productId: 21,
      },
    );

    expect(context.product).toMatchObject({
      usage: 'scan_ordering',
      packageVersion: 1,
      personCount: 2,
      validDays: 7,
    });
    expect(context.product.packageSnapshot?.versionId).toBe(5);
    expect(context.product.packageSnapshot?.items).toHaveLength(1);
  });

  it('餐饮门店：商品用途为非餐饮/空间券时按商品不存在拦截', async () => {
    prismaService.marketingCustomer.findFirst.mockResolvedValue({
      id: 1,
      balance: 0,
    });
    prismaService.marketingProduct.findFirst.mockResolvedValue(
      mockVoucherProduct({ usage: 'space' }),
    );

    await expect(
      service.resolveContext(buildVoucherContext('catering'), {
        storeId: STORE_ID,
        productId: 21,
      }),
    ).rejects.toThrow('商品不存在或已下架');
    expect(
      prismaService.marketingProductPackageVersion.findFirst,
    ).not.toHaveBeenCalled();
  });

  it('餐饮门店：套餐模板版本缺失时明确提示套餐不可售', async () => {
    prismaService.marketingCustomer.findFirst.mockResolvedValue({
      id: 1,
      balance: 0,
    });
    prismaService.marketingProduct.findFirst.mockResolvedValue(
      mockVoucherProduct(),
    );
    prismaService.marketingProductPackageVersion.findFirst.mockResolvedValue(
      null,
    );

    await expect(
      service.resolveContext(buildVoucherContext('catering'), {
        storeId: STORE_ID,
        productId: 21,
      }),
    ).rejects.toThrow('套餐内容暂不可售，请稍后重试');
  });

  it('非餐饮门店：spaces 用途团购券可购买，不会加载餐饮套餐快照', async () => {
    prismaService.marketingCustomer.findFirst.mockResolvedValue({
      id: 1,
      balance: 0,
    });
    prismaService.marketingProduct.findFirst.mockResolvedValue(
      mockVoucherProduct({ usage: 'space', packageVersion: 0 }),
    );

    const context = await service.resolveContext(
      buildVoucherContext('general'),
      {
        storeId: STORE_ID,
        productId: 21,
      },
    );

    expect(context.product.usage).toBe('space');
    expect(context.product.packageKind).toBe('none');
    expect(context.product.packageSnapshot).toBeNull();
    expect(context.product.spacePackageSnapshot).toBeNull();
    expect(
      prismaService.marketingProductPackageVersion.findFirst,
    ).not.toHaveBeenCalled();
  });

  const mockSpacePackageVersion = () => ({
    id: 9,
    version: 2,
    packageName: '欢聚套餐',
    rightsDescription: '仅限小包/中包',
    personCount: 4,
    validDays: 30,
    originalAmountFen: 50000,
    spacePolicy: 'waived',
    spaceIncludedMinutes: null,
    spaceHourlyRateFen: null,
    spaceReferencePriceFen: 10000,
    spaceUsageNotes: '整券一次核销',
    spaceLines: [
      {
        kind: 'goods',
        productId: 12,
        productNameSnapshot: '嘉士伯',
        unitSnapshot: '瓶',
        categoryNameSnapshot: '啤酒',
        imageUrlSnapshot: null,
        quantityPerPack: 20,
        unitPriceFen: 1200,
        unitCostFen: 600,
        serviceMinutes: null,
        commissionServiceId: null,
        commissionServiceNameSnapshot: null,
        lineAmountFen: 24000,
        sortOrder: 0,
      },
    ],
    spaceTypes: [{ spaceTypeId: 3, spaceTypeNameSnapshot: '小包' }],
  });

  it('非餐饮门店：空间套餐读取空间套餐版本快照，人数与有效期取快照口径', async () => {
    prismaService.marketingCustomer.findFirst.mockResolvedValue({
      id: 1,
      balance: 0,
    });
    prismaService.marketingProduct.findFirst.mockResolvedValue(
      mockVoucherProduct({ usage: 'space', packageVersion: 2 }),
    );
    prismaService.marketingProductPackageVersion.findFirst.mockResolvedValue(
      mockSpacePackageVersion(),
    );

    const context = await service.resolveContext(
      buildVoucherContext('general'),
      { storeId: STORE_ID, productId: 21 },
    );

    expect(
      prismaService.marketingProductPackageVersion.findFirst,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { productId: 21, version: 2, usage: 'space' },
      }),
    );
    expect(context.product).toMatchObject({
      usage: 'space',
      packageVersion: 2,
      packageVersionId: 9,
      packageKind: 'space_fixed',
      personCount: 4,
      validDays: 30,
      packageSnapshot: null,
      spacePackageSnapshot: expect.objectContaining({
        versionId: 9,
        spacePolicy: 'waived',
        includedMinutes: null,
        hourlyRateFen: null,
        referenceSpacePriceFen: 10000,
        applicableSpaceTypes: [
          { spaceTypeId: 3, spaceTypeNameSnapshot: '小包' },
        ],
      }),
    });
    expect(context.product.spacePackageSnapshot?.lines).toHaveLength(1);
  });

  it('非餐饮门店：空间套餐版本快照缺失时报错，不静默退化为普通券', async () => {
    prismaService.marketingCustomer.findFirst.mockResolvedValue({
      id: 1,
      balance: 0,
    });
    prismaService.marketingProduct.findFirst.mockResolvedValue(
      mockVoucherProduct({ usage: 'space', packageVersion: 3 }),
    );
    prismaService.marketingProductPackageVersion.findFirst.mockResolvedValue(
      null,
    );

    await expect(
      service.resolveContext(buildVoucherContext('general'), {
        storeId: STORE_ID,
        productId: 21,
      }),
    ).rejects.toThrow('套餐内容暂不可售，请稍后重试');
  });

  it('总开关关闭时拦截空间套餐新售，不查询版本快照', async () => {
    configService.get.mockReturnValue(false);
    prismaService.marketingCustomer.findFirst.mockResolvedValue({
      id: 1,
      balance: 0,
    });
    prismaService.marketingProduct.findFirst.mockResolvedValue(
      mockVoucherProduct({ usage: 'space', packageVersion: 2 }),
    );

    await expect(
      service.resolveContext(buildVoucherContext('general'), {
        storeId: STORE_ID,
        productId: 21,
      }),
    ).rejects.toThrow('空间团购套餐已暂停销售，请稍后重试');
    expect(
      prismaService.marketingProductPackageVersion.findFirst,
    ).not.toHaveBeenCalled();
  });

  it('空间套餐报价/下单前校验：限购份数不满足时直接拒绝，不查库存', async () => {
    prismaService.marketingCustomer.findFirst.mockResolvedValue({
      id: 1,
      balance: 0,
    });
    prismaService.marketingProduct.findFirst.mockResolvedValue(
      mockVoucherProduct({ usage: 'space', packageVersion: 2 }),
    );
    prismaService.marketingProductPackageVersion.findFirst.mockResolvedValue(
      mockSpacePackageVersion(),
    );
    const context = await service.resolveContext(
      buildVoucherContext('general'),
      { storeId: STORE_ID, productId: 21 },
    );

    await expect(
      service.assertSpacePackageOrderable(context, 2),
    ).rejects.toThrow('该空间套餐每单限购 1 份，整券一次核销');
    expect(prismaService.product.findMany).not.toHaveBeenCalled();
  });
});
