import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '../../prisma/prisma.service';
import { ClubVoucherOrderQueryService } from './club-voucher-order-query.service';
import { VOUCHER_ORDER_SORT_MAP } from './club-voucher-order-query.helper';
import type { ClubCurrentContext } from '../stores/club-stores.types';
import {
  decodeClubCursor,
  encodeClubCursor,
} from '../shared/club-keyset-cursor.util';

const buildContext = (): ClubCurrentContext =>
  ({
    user: { id: 201, phone: '13800138000' },
    store: { id: 11, name: '望京店' },
  }) as unknown as ClubCurrentContext;

/** 券订单列表行（与 VOUCHER_ORDER_LIST_SELECT 白名单一致） */
const buildRow = (
  id: number,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  id,
  storeId: 11,
  productId: 7,
  orderNo: `VO${id}`,
  voucherCode: `VC${id}`,
  platform: 'douyin',
  productName: '双人套餐',
  quantity: 1,
  personCount: 2,
  originalAmountFen: 20_000,
  discountAmountFen: 2_000,
  paidAmountFen: 18_000,
  status: 'pending',
  expiresAt: new Date('2026-12-31T00:00:00.000Z'),
  createdAt: new Date(1_761_100_000_000),
  usedAt: null,
  verifyAt: null,
  refundAt: null,
  ...overrides,
});

describe('ClubVoucherOrderQueryService · keyset 分页', () => {
  let service: ClubVoucherOrderQueryService;

  const prismaService = {
    clubVoucherOrder: {
      findMany: jest.fn(),
      findFirst: jest.fn(),
      updateMany: jest.fn(),
    },
    marketingProduct: { findMany: jest.fn() },
    store: { findMany: jest.fn() },
  };

  beforeEach(async () => {
    jest.clearAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ClubVoucherOrderQueryService,
        { provide: PrismaService, useValue: prismaService },
      ],
    }).compile();

    service = module.get<ClubVoucherOrderQueryService>(
      ClubVoucherOrderQueryService,
    );

    prismaService.marketingProduct.findMany.mockResolvedValue([
      { id: 7, image: 'https://cdn.example.com/1.jpg' },
    ]);
    prismaService.store.findMany.mockResolvedValue([
      { id: 11, name: '望京店' },
    ]);
  });

  it('排序声明与游标键同序：末位 id 兜底、可空键 NULLS LAST', () => {
    for (const [, spec] of Object.entries(VOUCHER_ORDER_SORT_MAP)) {
      expect(spec.orderBy).toHaveLength(spec.keys.length + 1);
      expect(spec.orderBy[spec.orderBy.length - 1]).toEqual({ id: 'desc' });

      spec.keys.forEach((key, index) => {
        const orderEntry = spec.orderBy[index];
        expect(Object.keys(orderEntry)).toEqual([key.field]);
        const value = Object.values(orderEntry)[0];
        if (key.nullable) {
          expect(value).toEqual({ sort: 'desc', nulls: 'last' });
        } else {
          expect(value).toBe('desc');
        }
      });
    }
  });

  it('首屏不带游标条件，多取一行判末页', async () => {
    prismaService.clubVoucherOrder.findMany.mockResolvedValue([buildRow(1)]);

    const result = await service.listVoucherOrders(buildContext(), {});

    const findManyArg =
      prismaService.clubVoucherOrder.findMany.mock.calls[0][0];
    expect(findManyArg).toMatchObject({
      where: { userId: 201, status: { not: 'unpaid' } },
      orderBy: VOUCHER_ORDER_SORT_MAP.all.orderBy,
      take: 21,
    });
    expect(findManyArg).not.toHaveProperty('skip');
    expect(result.hasMore).toBe(false);
    expect(result.nextCursor).toBeNull();
  });

  it('翻页把游标条件放进 AND，不与状态筛选的 OR 互相覆盖', async () => {
    const createdAt = new Date(1_761_100_000_000);
    const cursor = encodeClubCursor([createdAt], 18);
    prismaService.clubVoucherOrder.findMany.mockResolvedValue([]);

    await service.listVoucherOrders(buildContext(), {
      status: 'pending',
      cursor,
    });

    const where =
      prismaService.clubVoucherOrder.findMany.mock.calls[0][0].where;
    expect(where.AND).toHaveLength(2);
    // [0] 状态筛选（自身含 OR），[1] 游标条件
    expect(where.AND[0]).toHaveProperty('OR');
    expect(where.AND[1]).toEqual({
      OR: [{ createdAt: { lt: createdAt } }, { createdAt, id: { lt: 18 } }],
    });
  });

  it('待使用 Tab 包含顾客自核销待履约券（餐饮/空间同口径）；已使用 Tab 排除它们', async () => {
    prismaService.clubVoucherOrder.findMany.mockResolvedValue([]);

    await service.listVoucherOrders(buildContext(), { status: 'pending' });

    const pendingWhere =
      prismaService.clubVoucherOrder.findMany.mock.calls[0][0].where;
    expect(pendingWhere.OR).toEqual(
      expect.arrayContaining([
        {
          status: 'used',
          verifyAt: { not: null },
          usedAt: null,
          usedSessionId: null,
          usedScanOrderId: null,
          expiresAt: expect.anything(),
        },
      ]),
    );

    prismaService.clubVoucherOrder.findMany.mockResolvedValue([]);
    await service.listVoucherOrders(buildContext(), { status: 'used' });

    const usedWhere =
      prismaService.clubVoucherOrder.findMany.mock.calls[1][0].where;
    expect(usedWhere.AND).toEqual([
      { status: 'used' },
      {
        OR: [
          { verifyAt: null },
          { usedAt: { not: null } },
          { usedSessionId: { not: null } },
          { usedScanOrderId: { not: null } },
        ],
      },
    ]);
  });

  it('空间套餐券顾客自核销未履约：过期后派生 expired，且已过期/待使用筛选不再限定餐饮用途', async () => {
    prismaService.clubVoucherOrder.findMany.mockResolvedValue([]);
    await service.listVoucherOrders(buildContext(), { status: 'expired' });
    const expiredWhere =
      prismaService.clubVoucherOrder.findMany.mock.calls[0][0].where;
    expect(expiredWhere.OR).toEqual(
      expect.arrayContaining([
        {
          status: 'used',
          expiresAt: expect.anything(),
          verifyAt: { not: null },
          usedAt: null,
          usedSessionId: null,
          usedScanOrderId: null,
        },
      ]),
    );

    prismaService.clubVoucherOrder.findMany.mockResolvedValue([
      buildRow(31, {
        status: 'used',
        usage: 'space',
        verifyAt: new Date(1_700_000_000_000),
        usedAt: null,
        usedSessionId: null,
        usedScanOrderId: null,
        expiresAt: new Date(1_700_000_000_000),
      }),
    ]);
    const result = await service.listVoucherOrders(buildContext(), {});
    expect(result.items[0]).toMatchObject({
      status: 'expired',
      statusLabel: '已过期',
    });
  });

  it('读接口不写库：已过期的 pending 单只在返回态派生为 expired', async () => {
    const overdue = buildRow(2, {
      status: 'pending',
      expiresAt: new Date(1_700_000_000_000),
    });
    prismaService.clubVoucherOrder.findMany.mockResolvedValue([overdue]);

    const result = await service.listVoucherOrders(buildContext(), {});

    expect(prismaService.clubVoucherOrder.updateMany).not.toHaveBeenCalled();
    expect(result.items[0]).toMatchObject({
      status: 'expired',
      statusLabel: '已过期',
      // 金额口径不变：过期只影响状态与文案
      paidAmountFen: 18_000,
      originalAmountFen: 20_000,
      discountAmountFen: 2_000,
    });
  });

  it('读接口不写库：顾客已确认核销但未履约且已过期的 used 单派生为 expired', async () => {
    const overdue = buildRow(11, {
      status: 'used',
      usage: 'scan_ordering',
      verifyAt: new Date(1_700_000_000_000),
      usedAt: null,
      usedSessionId: null,
      usedScanOrderId: null,
      expiresAt: new Date(1_700_000_000_000),
    });
    prismaService.clubVoucherOrder.findMany.mockResolvedValue([overdue]);

    const result = await service.listVoucherOrders(buildContext(), {});

    expect(prismaService.clubVoucherOrder.updateMany).not.toHaveBeenCalled();
    expect(result.items[0]).toMatchObject({
      status: 'expired',
      statusLabel: '已过期',
    });
  });

  it('店员已完成履约的 used 券即使过有效期也不派生为 expired', async () => {
    const fulfilled = buildRow(12, {
      status: 'used',
      verifyAt: new Date(1_700_000_000_000),
      usedAt: new Date(1_700_000_000_000),
      usedScanOrderId: 88,
      expiresAt: new Date(1_700_000_000_000),
    });
    prismaService.clubVoucherOrder.findMany.mockResolvedValue([fulfilled]);

    const result = await service.listVoucherOrders(buildContext(), {});

    expect(result.items[0]).toMatchObject({
      status: 'used',
      statusLabel: '已使用',
    });
  });

  it('顾客自核销未履约：餐饮显示「已核销，待商家录单」，空间显示「已核销，待商家开台」，已绑会话显示「已开台使用」', async () => {
    const catering = buildRow(13, {
      status: 'used',
      usage: 'scan_ordering',
      verifyAt: new Date(1_761_200_000_000),
      usedAt: null,
      usedSessionId: null,
      usedScanOrderId: null,
      expiresAt: new Date('2026-12-31T00:00:00.000Z'),
    });
    const space = buildRow(14, {
      status: 'used',
      usage: 'space',
      verifyAt: new Date(1_761_200_000_000),
      usedAt: null,
      usedSessionId: null,
      usedScanOrderId: null,
      expiresAt: new Date('2026-12-31T00:00:00.000Z'),
    });
    const spaceBound = buildRow(15, {
      status: 'used',
      usage: 'space',
      verifyAt: null,
      usedAt: new Date(1_761_200_000_000),
      usedSessionId: 88,
      usedScanOrderId: null,
      expiresAt: new Date('2026-12-31T00:00:00.000Z'),
    });
    prismaService.clubVoucherOrder.findMany.mockResolvedValue([
      catering,
      space,
      spaceBound,
    ]);

    const result = await service.listVoucherOrders(buildContext(), {});

    expect(result.items[0]).toMatchObject({
      status: 'used',
      statusLabel: '已核销，待商家录单',
    });
    expect(result.items[1]).toMatchObject({
      status: 'used',
      statusLabel: '已核销，待商家开台',
    });
    expect(result.items[2]).toMatchObject({
      status: 'used',
      statusLabel: '已开台使用',
    });
  });

  it('详情读同样不写库，过期券返回 expired', async () => {
    prismaService.clubVoucherOrder.findFirst.mockResolvedValue(
      buildRow(3, {
        status: 'pending',
        expiresAt: new Date(1_700_000_000_000),
        paymentChannel: 'wechat',
        usedStoreId: null,
        refundAmountFen: null,
        pointsDeductFen: 0,
        pointsUsed: 0,
        remark: null,
        breakdownItems: null,
      }),
    );

    const detail = await service.getVoucherOrderDetail(buildContext(), 'VO3');

    expect(prismaService.clubVoucherOrder.updateMany).not.toHaveBeenCalled();
    expect(detail).toMatchObject({ status: 'expired', statusLabel: '已过期' });
  });

  it('按券码查询同样只派生状态，不写库', async () => {
    prismaService.clubVoucherOrder.findFirst.mockResolvedValue({
      id: 4,
      storeId: 11,
      productName: '双人套餐',
      personCount: 2,
      guestName: '张三',
      guestPhone: '13800138000',
      guestType: 'member',
      paidAmountFen: 18_000,
      status: 'pending',
      expiresAt: new Date(1_700_000_000_000),
      usedSessionId: null,
      quantity: 1,
    });

    const found = await service.findByVoucherCode('VC4', 11);

    expect(prismaService.clubVoucherOrder.updateMany).not.toHaveBeenCalled();
    expect(found?.status).toBe('expired');
    expect(found?.paidAmountFen).toBe(18_000);
  });

  it('有下一页时按当前 Tab 的排序键编码游标（refunded 用 refundAt）', async () => {
    const refundedAt = new Date(1_761_050_000_000);
    const rows = [
      buildRow(5, { status: 'refunded', refundAt: refundedAt }),
      buildRow(6, { status: 'refunded', refundAt: null }),
    ];
    prismaService.clubVoucherOrder.findMany.mockResolvedValue(rows);

    const result = await service.listVoucherOrders(buildContext(), {
      status: 'refunded',
      limit: 1,
    });

    expect(result.hasMore).toBe(true);
    expect(
      decodeClubCursor(
        result.nextCursor ?? undefined,
        VOUCHER_ORDER_SORT_MAP.refunded.keys,
      ),
    ).toEqual({
      values: [refundedAt, new Date(1_761_100_000_000)],
      id: 5,
    });
  });

  it('游标与当前 Tab 的排序键不匹配时 400，且不查库', async () => {
    const usedCursor = encodeClubCursor(
      [null, null, new Date(1_761_100_000_000)],
      5,
    );

    await expect(
      service.listVoucherOrders(buildContext(), {
        status: 'all',
        cursor: usedCursor,
      }),
    ).rejects.toThrow('cursor 格式不合法');
    expect(prismaService.clubVoucherOrder.findMany).not.toHaveBeenCalled();
  });

  it('列表返回券用途，历史/测试行缺失 usage 时兜底 space', async () => {
    prismaService.clubVoucherOrder.findMany.mockResolvedValue([
      buildRow(9, { usage: 'scan_ordering' }),
      buildRow(10),
    ]);

    const result = await service.listVoucherOrders(buildContext(), {});

    expect(result.items[0].usage).toBe('scan_ordering');
    expect(result.items[1].usage).toBe('space');
  });

  it('餐饮详情返回冻结套餐明细、原价合计、绑定结果与核销经办人', async () => {
    prismaService.clubVoucherOrder.findFirst.mockResolvedValue(
      buildRow(8, {
        usage: 'scan_ordering',
        packageVersion: 2,
        packageName: '双人套餐',
        rightsDescription: '到店出示券码由店员核销',
        validDaysSnapshot: 7,
        usedScanOrderId: 18,
        usedScanOrder: { orderNo: 'SO20261215143000001' },
        usedByStaffName: '店长小李',
        paymentChannel: 'balance',
        usedStoreId: 11,
        refundAmountFen: null,
        pointsDeductFen: 0,
        pointsUsed: 0,
        remark: null,
        breakdownItems: null,
        packageItems: [
          {
            menuProductId: 12,
            menuProductNameSnapshot: '招牌牛肉面',
            categoryNameSnapshot: '主食',
            imageUrlSnapshot: null,
            quantityPerPack: 2,
            purchaseQuantity: 2,
            totalQuantity: 4,
            unitOriginalPriceFen: 2400,
            lineOriginalAmountFen: 9600,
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
      }),
    );

    prismaService.store.findMany.mockResolvedValue([
      { id: 11, name: '望京店' },
    ]);

    const detail = await service.getVoucherOrderDetail(buildContext(), 'VO8');

    expect(detail).toMatchObject({
      usage: 'scan_ordering',
      usedStoreName: '望京店',
      usedScanOrderNo: 'SO20261215143000001',
      packageVersion: 2,
      packageName: '双人套餐',
      rightsDescription: '到店出示券码由店员核销',
      validDaysSnapshot: 7,
      usedScanOrderId: 18,
      usedByStaffName: '店长小李',
      packageOriginalAmountFen: 9600,
      packageItems: [
        {
          menuProductId: '12',
          menuProductName: '招牌牛肉面',
          categoryName: '主食',
          quantityPerPack: 2,
          purchaseQuantity: 2,
          totalQuantity: 4,
          unitPriceFen: 2400,
          lineAmountFen: 9600,
          sortOrder: 0,
          specs: [
            {
              specOptionId: '11',
              name: '大份',
              groupName: '份量',
              extraPriceFen: 200,
              sortOrder: 0,
            },
          ],
        },
      ],
    });
  });

  it('列表按权威字段返回 packageKind：普通券 / 空间套餐 / 餐饮固定套餐', async () => {
    prismaService.clubVoucherOrder.findMany.mockResolvedValue([
      buildRow(20, {
        usage: 'space',
        packageVersionId: null,
        packageVersion: null,
      }),
      buildRow(21, { usage: 'space', packageVersionId: 9, packageVersion: 2 }),
      buildRow(22, { usage: 'scan_ordering', packageVersion: 1 }),
    ]);

    const result = await service.listVoucherOrders(buildContext(), {});

    expect(result.items.map((item) => item.packageKind)).toEqual([
      'none',
      'space_fixed',
      'catering_fixed',
    ]);
  });

  it('空间套餐详情返回冻结规则/明细/适用类型，不返回餐饮明细与成本', async () => {
    prismaService.clubVoucherOrder.findFirst.mockResolvedValue(
      buildRow(16, {
        usage: 'space',
        packageVersionId: 9,
        packageVersion: 2,
        packageName: '欢聚套餐',
        rightsDescription: '仅限小包/中包',
        validDaysSnapshot: 30,
        spacePolicy: 'included_minutes',
        spaceIncludedMinutes: 180,
        spaceHourlyRateFen: 6000,
        spaceReferencePriceFen: 10000,
        spaceUsageNotes: '整券一次核销',
        spacePackageLines: [
          {
            kind: 'goods',
            productId: 12,
            productNameSnapshot: '嘉士伯',
            unitSnapshot: '瓶',
            categoryNameSnapshot: '啤酒',
            imageUrlSnapshot: null,
            quantityPerPack: 20,
            purchaseQuantity: 2,
            totalQuantity: 40,
            unitOriginalPriceFen: 1200,
            lineOriginalAmountFen: 48000,
            serviceMinutes: null,
            sortOrder: 0,
          },
          {
            kind: 'service',
            productId: null,
            productNameSnapshot: '推拿',
            unitSnapshot: '次',
            categoryNameSnapshot: null,
            imageUrlSnapshot: null,
            quantityPerPack: 1,
            purchaseQuantity: 2,
            totalQuantity: 2,
            unitOriginalPriceFen: 6000,
            lineOriginalAmountFen: 12000,
            serviceMinutes: 40,
            sortOrder: 1,
          },
        ],
        spacePackageSpaceTypes: [
          { spaceTypeId: 3, spaceTypeNameSnapshot: '小包', sortOrder: 0 },
        ],
        usedSessionId: null,
        usedScanOrderId: null,
        usedScanOrder: null,
        paymentChannel: 'balance',
        usedStoreId: null,
        refundAmountFen: null,
        pointsDeductFen: 0,
        pointsUsed: 0,
        remark: null,
        breakdownItems: null,
      }),
    );

    const detail = await service.getVoucherOrderDetail(buildContext(), 'VO16');

    expect(detail).toMatchObject({
      usage: 'space',
      packageKind: 'space_fixed',
      statusLabel: '待使用',
      packageVersion: 2,
      packageName: '欢聚套餐',
      rightsDescription: '仅限小包/中包',
      validDaysSnapshot: 30,
      spacePackage: {
        spacePolicy: 'included_minutes',
        spacePolicyLabel: '含时（超时另计）',
        feeDescription: '本次开台含 180 分钟，超出部分按 ¥60.00/小时计费',
        includedMinutes: 180,
        hourlyRateFen: 6000,
        referenceSpacePriceFen: 10000,
        usageNotes: '整券一次核销',
        applicableSpaceTypes: [{ spaceTypeId: '3', name: '小包' }],
        lines: [
          {
            kind: 'goods',
            productId: '12',
            productName: '嘉士伯',
            unit: '瓶',
            categoryName: '啤酒',
            quantityPerPack: 20,
            purchaseQuantity: 2,
            totalQuantity: 40,
            unitPriceFen: 1200,
            lineAmountFen: 48000,
            sortOrder: 0,
          },
          {
            kind: 'service',
            productName: '推拿',
            unit: '次',
            quantityPerPack: 1,
            purchaseQuantity: 2,
            totalQuantity: 2,
            unitPriceFen: 6000,
            lineAmountFen: 12000,
            serviceMinutes: 40,
            sortOrder: 1,
          },
        ],
        originalAmountFen: 40000,
      },
    });
    expect(detail).not.toHaveProperty('packageItems');
    expect(detail).not.toHaveProperty('usedSessionId');
    expect(JSON.stringify(detail)).not.toContain('CostFen');
    expect(JSON.stringify(detail)).not.toContain('commission');
  });

  it('空间套餐已绑定开台会话：详情返回 usedSessionId 与「已开台使用」', async () => {
    prismaService.clubVoucherOrder.findFirst.mockResolvedValue(
      buildRow(17, {
        usage: 'space',
        status: 'used',
        packageVersionId: 9,
        packageVersion: 2,
        verifyAt: null,
        usedAt: new Date(1_761_300_000_000),
        usedSessionId: 88,
        usedScanOrderId: null,
        usedScanOrder: null,
        spacePolicy: 'waived',
        spaceIncludedMinutes: null,
        spaceHourlyRateFen: null,
        spaceReferencePriceFen: 0,
        spaceUsageNotes: null,
        spacePackageLines: [
          {
            kind: 'goods',
            productId: 12,
            productNameSnapshot: '嘉士伯',
            unitSnapshot: '瓶',
            categoryNameSnapshot: '啤酒',
            imageUrlSnapshot: null,
            quantityPerPack: 20,
            purchaseQuantity: 1,
            totalQuantity: 20,
            unitOriginalPriceFen: 1200,
            lineOriginalAmountFen: 24000,
            serviceMinutes: null,
            sortOrder: 0,
          },
        ],
        spacePackageSpaceTypes: [],
        paymentChannel: 'balance',
        usedStoreId: null,
        refundAmountFen: null,
        pointsDeductFen: 0,
        pointsUsed: 0,
        remark: null,
        breakdownItems: null,
      }),
    );

    const detail = await service.getVoucherOrderDetail(buildContext(), 'VO17');

    expect(detail).toMatchObject({
      status: 'used',
      statusLabel: '已开台使用',
      usedSessionId: 88,
      packageKind: 'space_fixed',
    });
  });

  it('空间套餐订单快照缺失时详情报错，不静默降级为普通券', async () => {
    prismaService.clubVoucherOrder.findFirst.mockResolvedValue(
      buildRow(18, {
        usage: 'space',
        packageVersionId: 9,
        packageVersion: 2,
        spacePolicy: null,
        spacePackageLines: [],
        spacePackageSpaceTypes: [],
        paymentChannel: 'balance',
        usedStoreId: null,
        usedSessionId: null,
        usedScanOrderId: null,
        usedScanOrder: null,
        refundAmountFen: null,
        pointsDeductFen: 0,
        pointsUsed: 0,
        remark: null,
        breakdownItems: null,
      }),
    );

    await expect(
      service.getVoucherOrderDetail(buildContext(), 'VO18'),
    ).rejects.toThrow('套餐内容信息异常，请联系门店处理');
  });
});
