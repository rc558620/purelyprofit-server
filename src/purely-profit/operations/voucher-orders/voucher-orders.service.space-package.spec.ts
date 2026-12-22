// 商家券单列表：空间套餐摘要批量加载（单次查询、不逐行 N+1）与类型派生
import {
  buildVoucherOrderListRow,
  createVoucherOrdersTestService,
  voucherOrdersSpecUser,
} from './voucher-orders.spec-helpers';

describe('VoucherOrdersService 空间套餐列表摘要', () => {
  it('空间套餐行返回 packageKind 与内容摘要，明细按页内券单一次批量查询', async () => {
    const { service, prisma } = await createVoucherOrdersTestService();
    const createdAt = new Date('2026-12-20T02:00:00.000Z');
    prisma.clubVoucherOrder.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          ...buildVoucherOrderListRow(8, createdAt),
          productName: '欢聚套餐',
          packageName: '欢聚套餐',
          packageVersionId: 9,
          packageVersion: 2,
          spacePolicy: 'waived',
          spaceIncludedMinutes: null,
          spaceHourlyRateFen: null,
          spaceReferencePriceFen: 0,
        },
        buildVoucherOrderListRow(9, createdAt),
      ]);
    prisma.clubVoucherOrder.count.mockResolvedValue(2);
    prisma.clubVoucherOrderSpacePackageLine.findMany.mockResolvedValue([
      {
        voucherOrderId: 8,
        kind: 'goods',
        productNameSnapshot: '百威啤酒',
        unitSnapshot: '瓶',
        quantityPerPack: 20,
        purchaseQuantity: 1,
        totalQuantity: 20,
        serviceMinutes: null,
      },
    ]);

    const result = await service.listVoucherOrders(voucherOrdersSpecUser, {
      limit: 20,
      offset: 0,
    });

    expect(
      prisma.clubVoucherOrderSpacePackageLine.findMany,
    ).toHaveBeenCalledTimes(1);
    const summaryQuery =
      prisma.clubVoucherOrderSpacePackageLine.findMany.mock.calls[0][0];
    expect(summaryQuery.where).toEqual({ voucherOrderId: { in: [8] } });
    expect(result.items[0]).toMatchObject({
      productName: '欢聚套餐',
      packageKind: 'space_fixed',
      spacePackage: {
        version: 2,
        spacePolicy: 'waived',
        spacePolicyLabel: '本次免空间费',
        feeDescription: '本次开台至结账免空间费',
        lines: [
          {
            kind: 'goods',
            productName: '百威啤酒',
            unit: '瓶',
            totalQuantity: 20,
          },
        ],
      },
    });
    expect(result.items[1]).toMatchObject({
      packageKind: 'none',
      spacePackage: null,
    });
  });

  it('整页均非空间套餐时不触发套餐明细查询', async () => {
    const { service, prisma } = await createVoucherOrdersTestService();
    prisma.clubVoucherOrder.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        buildVoucherOrderListRow(10, new Date('2026-12-20T02:00:00.000Z')),
      ]);
    prisma.clubVoucherOrder.count.mockResolvedValue(1);

    const result = await service.listVoucherOrders(voucherOrdersSpecUser, {
      limit: 20,
      offset: 0,
    });
    expect(
      prisma.clubVoucherOrderSpacePackageLine.findMany,
    ).not.toHaveBeenCalled();
    expect(result.items[0].packageKind).toBe('none');
  });
});
