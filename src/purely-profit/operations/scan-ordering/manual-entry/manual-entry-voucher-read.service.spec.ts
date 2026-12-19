// 纯利宝餐饮团购券只读查券单测：回填字段、手机权限、错误分支与无写入副作用
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { MANUAL_ENTRY_VOUCHER_ERROR_CODE } from './manual-entry-voucher.errors';
import {
  assertManualEntryVoucherNoWrites,
  buildManualEntryVoucherMenuProducts,
  buildManualEntryVoucherTestOrder,
  captureManualEntryVoucherError,
  createManualEntryVoucherHarness,
  expectManualEntryVoucherError,
  voucherSpecUser,
} from './manual-entry-voucher.test-helpers';

const user = voucherSpecUser;

describe('ManualEntryVoucherService.readVoucher', () => {
  it('返回授权回填字段、套餐展开明细与权威金额，且不泄漏无关会员资产', async () => {
    const { service, prisma } = createManualEntryVoucherHarness();

    const result = await service.readVoucher(user, {
      grouponCode: ' 123456 789012 ',
    });

    expect(result).toMatchObject({
      usage: 'scan_ordering',
      platform: 'chunlibao',
      voucherCode: '123456789012',
      orderNo: 'VO202612150001',
      status: 'pending',
      voucherVersion: 'v1:501:9:2',
      guestName: '张三',
      guestPhone: '13800138000',
      guestPhoneMasked: '138****8000',
      phoneAccess: 'full',
      personCount: 2,
      remark: '少辣',
      storeName: '测试餐厅',
      packageVersionId: 9,
      packageVersion: 2,
      packageName: '双人套餐',
      rightsDescription: '到店出示券码由店员核销',
      validDaysSnapshot: 7,
      purchaseQuantity: 2,
      packageOriginalAmountFen: 12800,
      packageDiscountAmountFen: 4000,
      paidAmountFen: 8800,
      inStoreReceivableFen: 0,
    });
    expect(result.packageItems).toHaveLength(2);
    expect(result.packageItems[0]).toMatchObject({
      menuProductId: 12,
      menuProductName: '招牌牛肉面',
      quantityPerPack: 2,
      purchaseQuantity: 2,
      totalQuantity: 4,
      unitOriginalPriceFen: 2200,
      lineOriginalAmountFen: 8800,
    });
    expect(result.packageItems[0].specs).toEqual([
      {
        specOptionId: 11,
        specGroupName: '份量',
        specOptionName: '大份',
        extraPriceFen: 0,
      },
    ]);
    expect(result).not.toHaveProperty('balanceFen');
    expect(result).not.toHaveProperty('customerId');
    expect(result).not.toHaveProperty('userId');
    expect(prisma.clubVoucherOrder.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { voucherCode: '123456789012' },
      }),
    );
    assertManualEntryVoucherNoWrites(prisma);
  });

  it('无 members:view 权限时完整手机号置空，只返回脱敏展示值与 masked 口径', async () => {
    const { service } = createManualEntryVoucherHarness(
      buildManualEntryVoucherTestOrder(),
      { canSeeFullPhone: false },
    );

    const result = await service.readVoucher(user, {
      grouponCode: '123456789012',
    });

    expect(result.guestPhone).toBeNull();
    expect(result.guestPhoneMasked).toBe('138****8000');
    expect(result.phoneAccess).toBe('masked');
  });

  it('券码格式非法（11 位 / 超长）直接拒绝且不查库', async () => {
    const { service, prisma } = createManualEntryVoucherHarness();
    await expectManualEntryVoucherError(
      service.readVoucher(user, { grouponCode: '12345678901' }),
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.CODE_FORMAT_INVALID,
    );
    await expectManualEntryVoucherError(
      service.readVoucher(user, { grouponCode: '1234567890123' }),
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.CODE_FORMAT_INVALID,
    );
    expect(prisma.clubVoucherOrder.findFirst).not.toHaveBeenCalled();
  });

  it('券不存在返回 404 与 NOT_FOUND 业务码', async () => {
    const { service } = createManualEntryVoucherHarness(null);
    await expect(
      service.readVoucher(user, { grouponCode: '123456789012' }),
    ).rejects.toBeInstanceOf(NotFoundException);
    const error = (await captureManualEntryVoucherError(
      service.readVoucher(user, { grouponCode: '123456789012' }),
    )) as NotFoundException;
    expect((error.getResponse() as { code: string }).code).toBe(
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.NOT_FOUND,
    );
  });

  it('跨店券只提示归属不符，不查询菜单/门店名/手机权限也不泄漏他店数据', async () => {
    const { service, prisma, commerceAccessService } =
      createManualEntryVoucherHarness(
        buildManualEntryVoucherTestOrder({ storeId: 99 }),
      );
    await expectManualEntryVoucherError(
      service.readVoucher(user, { grouponCode: '123456789012' }),
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.STORE_MISMATCH,
    );
    expect(prisma.scanOrderingMenuProduct.findMany).not.toHaveBeenCalled();
    expect(prisma.store.findUnique).not.toHaveBeenCalled();
    expect(
      commerceAccessService.canAccessStoreWithPermission,
    ).not.toHaveBeenCalled();
  });

  it('非餐饮用途券（空间券）在录入页明确拒绝', async () => {
    const { service } = createManualEntryVoucherHarness(
      buildManualEntryVoucherTestOrder({ usage: 'space' }),
    );
    await expectManualEntryVoucherError(
      service.readVoucher(user, { grouponCode: '123456789012' }),
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.USAGE_MISMATCH,
    );
  });

  it.each([
    ['未支付', { status: 'unpaid' }, MANUAL_ENTRY_VOUCHER_ERROR_CODE.UNPAID],
    [
      '已退款（优先于 refundNo）',
      { status: 'refunded', refundNo: 'RF-1' },
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.REFUNDED,
    ],
    [
      '退款占位中',
      { status: 'pending', refundNo: 'RF-2' },
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.REFUNDING,
    ],
    ['已使用状态', { status: 'used' }, MANUAL_ENTRY_VOUCHER_ERROR_CODE.USED],
    [
      '已绑定点餐单',
      { status: 'pending', usedScanOrderId: 88 },
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.USED,
    ],
    [
      '已绑定空间会话',
      { status: 'pending', usedSessionId: 7 },
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.USED,
    ],
    [
      '已过期状态',
      { status: 'expired' },
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.EXPIRED,
    ],
    [
      '有效期已过但状态仍 pending',
      { expiresAt: new Date(Date.now() - 1000) },
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.EXPIRED,
    ],
  ])('%s → 可操作错误码 %#', async (_name, overrides, code) => {
    const { service } = createManualEntryVoucherHarness(
      buildManualEntryVoucherTestOrder(overrides),
    );
    await expectManualEntryVoucherError(
      service.readVoucher(user, { grouponCode: '123456789012' }),
      code,
    );
  });

  it('用户端已自助核销（used + verifyAt）但尚未绑定点餐单的券仍可读券录单', async () => {
    const { service } = createManualEntryVoucherHarness(
      buildManualEntryVoucherTestOrder({
        status: 'used',
        verifyAt: new Date('2026-12-16T12:00:00.000Z'),
        usedScanOrderId: null,
        usedSessionId: null,
      }),
    );

    const result = await service.readVoucher(user, {
      grouponCode: '123456789012',
    });

    expect(result.voucherCode).toBe('123456789012');
  });

  it('套餐快照缺失时给出不可核销提示', async () => {
    const { service } = createManualEntryVoucherHarness(
      buildManualEntryVoucherTestOrder({
        packageVersionId: null,
        packageItems: [],
      }),
    );
    await expectManualEntryVoucherError(
      service.readVoucher(user, { grouponCode: '123456789012' }),
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.PACKAGE_MISSING,
    );
  });

  it('套餐当前不可履约时拒绝并透出可操作原因', async () => {
    const menuProducts = buildManualEntryVoucherMenuProducts();
    menuProducts[0].isActive = false;
    const { service } = createManualEntryVoucherHarness(
      buildManualEntryVoucherTestOrder(),
      { menuProducts },
    );
    const error = (await captureManualEntryVoucherError(
      service.readVoucher(user, { grouponCode: '123456789012' }),
    )) as BadRequestException;
    const response = error.getResponse() as { code: string; message: string };
    expect(response.code).toBe(
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.PACKAGE_FEASIBILITY,
    );
    expect(response.message).toContain('套餐不可履约');
    expect(response.message).toContain('已下架');
  });

  it('菜品后来新增必选规格组时，已售旧券仍可读取（不套用新规则）', async () => {
    const menuProducts = buildManualEntryVoucherMenuProducts();
    menuProducts[0].specGroups.push({
      id: 203,
      name: '餐具',
      selectionType: 'single',
      minSelections: 1,
      maxSelections: 1,
      isActive: true,
      sortOrder: 1,
      options: [
        {
          id: 401,
          name: '需要餐具',
          extraPrice: 0,
          isActive: true,
          sortOrder: 0,
        },
      ],
    });
    const { service } = createManualEntryVoucherHarness(
      buildManualEntryVoucherTestOrder(),
      { menuProducts },
    );

    const result = await service.readVoucher(user, {
      grouponCode: '123456789012',
    });

    expect(result.voucherCode).toBe('123456789012');
  });

  it('旧券快照引用的规格已停用时仍按不可履约拒绝', async () => {
    const menuProducts = buildManualEntryVoucherMenuProducts();
    menuProducts[0].specGroups[0].options[0].isActive = false;
    const { service } = createManualEntryVoucherHarness(
      buildManualEntryVoucherTestOrder(),
      { menuProducts },
    );

    await expectManualEntryVoucherError(
      service.readVoucher(user, { grouponCode: '123456789012' }),
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.PACKAGE_FEASIBILITY,
    );
  });
});
