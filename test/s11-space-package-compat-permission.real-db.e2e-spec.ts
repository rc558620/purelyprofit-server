/**
 * S11 验收用例真实库自动化（四）：用例 11 交互与权限（服务端口径）、12 兼容性
 */
import type { PrismaService } from '../src/prisma/prisma.service';
import {
  createS11Harness,
  createS11Prisma,
  previewAndCheckoutSession,
} from './s11-space-package.harness';
import {
  buildSpacePackageInput,
  createS11CommissionService,
  createS11Space,
  createS11SpacePackageProduct,
  createS11StoreEnv,
  createS11VoucherOrder,
} from './s11-space-package.fixtures';
import { ClubVoucherOrderQueryService } from '../src/purely-club/voucher-orders/club-voucher-order-query.service';
import { buildSpacePackageOpenQuoteVersion } from '../src/purely-profit/operations/spaces/space-session-package.shared';
import type { ClubCurrentContext } from '../src/purely-club/stores/club-stores.types';
import type { AuthenticatedUser } from '../src/purely-profit/auth/strategies/jwt.strategy';

jest.setTimeout(120_000);

describe('S11 空间套餐真实库验收：权限与兼容（11/12）', () => {
  let prisma: PrismaService;

  beforeAll(async () => {
    prisma = createS11Prisma();
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('11 权限与适用性：无提成权限裁剪金额字段、错空间类型/超容量拒绝、旧版客户端必须升级、错误用途拒绝', async () => {
    const env = await createS11StoreEnv(prisma);
    const h = createS11Harness(prisma, env);
    const commission = await createS11CommissionService(prisma, env.storeId, {
      name: '推拿',
      defaultCommissionFen: 1200,
    });
    const product = await createS11SpacePackageProduct(prisma, env, {
      name: '受限套餐',
      priceYuan: 50,
      personCount: 3,
      spacePackage: buildSpacePackageInput({
        spacePolicy: 'no_fee',
        applicableSpaceTypeIds: [env.otherSpaceTypeId],
        lines: [
          {
            kind: 'service',
            name: '推拿',
            unit: '次',
            quantity: 1,
            referencePrice: 100,
            serviceMinutes: 60,
            commissionServiceId: commission.id,
          },
        ],
      }),
    });
    const order = await createS11VoucherOrder(prisma, env, {
      productId: product.id,
      packageVersion: product.packageVersion,
      paidAmountFen: 5000,
      quantity: 1,
      personCount: 3,
    });
    const quote = buildSpacePackageOpenQuoteVersion({
      storeId: env.storeId,
      voucherOrderId: order.id,
      packageVersionId: order.packageVersionId,
      packageVersion: order.packageVersion,
      spaceId: env.spaceId,
    });

    // 无提成查看权限：读券/开台响应均不暴露提成服务关联字段（不能从摘要读到金额）
    h.setCanViewCommission(false);
    const restrictedRead = await h.services.voucherRead.readVoucher(
      env.user,
      order.voucherCode!,
      env.otherSpaceId,
    );
    expect(restrictedRead.spacePackage?.lines[0]).not.toHaveProperty(
      'commissionServiceId',
    );
    expect(restrictedRead.spacePackage?.lines[0]).not.toHaveProperty(
      'commissionServiceName',
    );
    // C 端详情同样不包含提成/成本字段
    const queryService = new ClubVoucherOrderQueryService(prisma);
    const clubContext = {
      user: { id: env.clubUserId } as AuthenticatedUser,
      store: { id: env.storeId } as never,
    } as ClubCurrentContext;
    const detail = await queryService.getVoucherOrderDetail(
      clubContext,
      order.orderNo,
    );
    const detailJson = JSON.stringify(detail);
    expect(detailJson).not.toContain('commissionService');
    expect(detailJson).not.toContain('unitCostFen');
    // 有权限时可看到关联提成
    h.setCanViewCommission(true);
    const fullRead = await h.services.voucherRead.readVoucher(
      env.user,
      order.voucherCode!,
      env.otherSpaceId,
    );
    expect(fullRead.spacePackage?.lines[0]).toMatchObject({
      commissionServiceId: commission.id,
      commissionServiceName: '推拿',
    });

    // 错空间类型：读券给出不可用原因，开台伪造/复用凭证也被拒绝
    const wrongTypeRead = await h.services.voucherRead.readVoucher(
      env.user,
      order.voucherCode!,
      env.spaceId,
    );
    expect(wrongTypeRead.applicability).toMatchObject({ applicable: false });
    expect(wrongTypeRead.applicability?.issues[0].kind).toBe(
      'space_type_not_applicable',
    );
    await expect(
      h.services.open.openSession(env.user, env.spaceId, {
        billingMode: 'items',
        voucherOrderId: order.id,
        openQuoteVersion: quote,
        idempotencyKey: `s11-11-wrong-type-${order.id}`,
      }),
    ).rejects.toThrow(/不适用于当前空间类型/);

    // 超容量：人数超过目标空间容量
    const smallSpace = await createS11Space(
      prisma,
      env.storeId,
      env.otherSpaceTypeId,
      {
        name: `${env.tag}-小空间`,
        capacity: 2,
      },
    );
    const capacityRead = await h.services.voucherRead.readVoucher(
      env.user,
      order.voucherCode!,
      smallSpace.id,
    );
    expect(capacityRead.applicability).toMatchObject({ applicable: false });
    expect(capacityRead.applicability?.issues[0].kind).toBe(
      'capacity_exceeded',
    );
    await expect(
      h.services.open.openSession(env.user, smallSpace.id, {
        billingMode: 'items',
        voucherOrderId: order.id,
        openQuoteVersion: capacityRead.openQuoteVersion!,
        idempotencyKey: `s11-11-capacity-${order.id}`,
        guestCount: 3,
      }),
    ).rejects.toThrow(/容量/);

    // 旧版客户端：持有套餐券码但缺 openQuoteVersion / idempotencyKey → 明确要求升级/重新读取
    await expect(
      h.services.open.openSession(env.user, env.otherSpaceId, {
        billingMode: 'items',
        prepaidVoucherCode: order.voucherCode!,
        prepaidVoucherPlatform: 'chunlibao',
      }),
    ).rejects.toThrow(/请升级收银端并重新读取券码/);
    await expect(
      h.services.open.openSession(env.user, env.otherSpaceId, {
        billingMode: 'items',
        voucherOrderId: order.id,
        openQuoteVersion: quote,
      }),
    ).rejects.toThrow(/缺少幂等键/);
    await expect(
      h.services.open.openSession(env.user, env.otherSpaceId, {
        billingMode: 'items',
        voucherOrderId: order.id,
        openQuoteVersion: 'spq1_invalid',
        idempotencyKey: `s11-11-bad-quote-${order.id}`,
      }),
    ).rejects.toThrow(/凭证已失效/);
    // 不允许叠加会员卡/手工预付/倒计时/旧手选提成
    await expect(
      h.services.open.openSession(env.user, env.otherSpaceId, {
        billingMode: 'items',
        voucherOrderId: order.id,
        openQuoteVersion: quote,
        idempotencyKey: `s11-11-conflict-${order.id}`,
        prepaidAmount: 10,
        prepaidPaymentMethod: 'cash',
      }),
    ).rejects.toThrow(/不支持与会员卡、手工预付/);
    // 以上失败均无会话/库存写入，券保持 pending
    expect(
      await prisma.spaceSession.count({ where: { storeId: env.storeId } }),
    ).toBe(0);
    expect(
      await prisma.inventoryAdjustmentLog.count({
        where: { storeId: env.storeId },
      }),
    ).toBe(0);
    expect(
      await prisma.clubVoucherOrder.findUniqueOrThrow({
        where: { id: order.id },
      }),
    ).toMatchObject({ status: 'pending', usedSessionId: null });

    // 正确空间类型 + 合法参数开台成功；无提成权限时开台响应也裁剪提成字段
    h.setCanViewCommission(false);
    const readable = await h.services.voucherRead.readVoucher(
      env.user,
      order.voucherCode!,
      env.otherSpaceId,
    );
    expect(readable.applicability?.applicable).toBe(true);
    const opened = await h.services.open.openSession(
      env.user,
      env.otherSpaceId,
      {
        billingMode: 'items',
        voucherOrderId: order.id,
        openQuoteVersion: readable.openQuoteVersion!,
        idempotencyKey: `s11-11-ok-${order.id}`,
      },
    );
    expect(opened.package?.items[0]).not.toHaveProperty('commissionServiceId');
    expect(opened.package?.items[0]).not.toHaveProperty(
      'commissionServiceName',
    );
    expect(opened.package?.items[0].assignments).toBeUndefined();
  });

  it('11 用途互斥：餐饮券不得进空间；空间套餐券不得按普通券/手工券放行', async () => {
    const env = await createS11StoreEnv(prisma);
    const h = createS11Harness(prisma, env);
    // 直接构造餐饮固定套餐券单（usage=scan_ordering）
    const cateringProduct = await prisma.marketingProduct.create({
      data: {
        storeId: env.storeId,
        categoryId: env.categoryId,
        name: '餐饮固定套餐',
        price: 9900,
        stock: 10,
        type: 'voucher',
        usage: 'scan_ordering',
        packageVersion: 1,
        validDays: 30,
      },
    });
    const cateringVersion = await prisma.marketingProductPackageVersion.create({
      data: {
        productId: cateringProduct.id,
        version: 1,
        usage: 'scan_ordering',
        packageName: '餐饮固定套餐',
        validDays: 30,
        originalAmountFen: 12000,
      },
    });
    const cateringOrder = await prisma.clubVoucherOrder.create({
      data: {
        voucherCode: `S11CAT${Date.now().toString(36)}`.toUpperCase(),
        storeId: env.storeId,
        userId: env.clubUserId,
        productId: cateringProduct.id,
        productName: '餐饮固定套餐',
        productPrice: 9900,
        usage: 'scan_ordering',
        packageVersionId: cateringVersion.id,
        packageVersion: 1,
        packageName: '餐饮固定套餐',
        orderNo: `S11CATO${Date.now().toString(36)}`.toUpperCase(),
        originalAmountFen: 9900,
        paidAmountFen: 9900,
        status: 'pending',
        expiresAt: new Date(Date.now() + 86400_000),
      },
    });
    // 空间读券拒绝餐饮券
    await expect(
      h.services.voucherRead.readVoucher(
        env.user,
        cateringOrder.voucherCode!,
        env.spaceId,
      ),
    ).rejects.toThrow(/餐饮套餐券，请在扫码点餐录入页核销/);
    // 空间开台拒绝餐饮券（旧字段与 voucherOrderId 两种入口）
    await expect(
      h.services.open.openSession(env.user, env.spaceId, {
        billingMode: 'items',
        prepaidVoucherCode: cateringOrder.voucherCode!,
        prepaidVoucherPlatform: 'chunlibao',
      }),
    ).rejects.toThrow(/餐饮套餐券/);
    await expect(
      h.services.open.openSession(env.user, env.spaceId, {
        billingMode: 'items',
        voucherOrderId: cateringOrder.id,
        idempotencyKey: `s11-11-catering-${cateringOrder.id}`,
      }),
    ).rejects.toThrow(/不是空间套餐券/);
    expect(
      await prisma.spaceSession.count({ where: { storeId: env.storeId } }),
    ).toBe(0);
    expect(
      await prisma.clubVoucherOrder.findUniqueOrThrow({
        where: { id: cateringOrder.id },
      }),
    ).toMatchObject({
      status: 'pending',
      usedSessionId: null,
      usedScanOrderId: null,
    });
  });

  it('12 兼容性：原无券开台/普通空间券/第三方手工券/餐饮券拒绝均保持原行为', async () => {
    const env = await createS11StoreEnv(prisma);
    const h = createS11Harness(prisma, env);

    // 原无券纯计时开台 + 结账
    const timedSession = await h.services.open.openSession(
      env.user,
      env.spaceId,
      {
        billingMode: 'timed',
        hourlyRate: 30,
        guestName: '普通客人',
        guestPhone: '13800138000',
      },
    );
    const timedSessionId = Number(timedSession.id);
    expect(timedSession.voucherOrderId).toBeUndefined();
    expect(timedSession.packageKind).toBeUndefined();
    await prisma.spaceSession.update({
      where: { id: timedSessionId },
      data: { startTime: new Date(Date.now() - (60 * 60000 - 3000)) },
    });
    const timedCheckout = await previewAndCheckoutSession(h, timedSessionId);
    expect(timedCheckout.preview.preview).toMatchObject({
      timeCost: 30,
      itemsCost: 0,
      totalAmount: 30,
    });
    expect(timedCheckout.checkout.salesOrder).toMatchObject({
      totalRevenue: 30,
      paymentMethod: 'cash',
    });
    expect(
      await prisma.saleOrder.findUniqueOrThrow({
        where: { id: Number(timedCheckout.checkout.salesOrder.id) },
      }),
    ).toMatchObject({ totalRevenue: 3000, totalProfit: 3000 });

    // 普通空间券（usage=space 且 packageVersion=0）：读券走普通券，不走空间套餐
    const legacyProduct = await prisma.marketingProduct.create({
      data: {
        storeId: env.storeId,
        categoryId: env.categoryId,
        name: '普通空间券',
        price: 8800,
        stock: 10,
        type: 'voucher',
        usage: 'space',
        billingMode: 'items',
        packageVersion: 0,
        validDays: 30,
      },
    });
    const legacyCode = `S11LEGACY${Date.now().toString(36)}`.toUpperCase();
    const legacyOrder = await prisma.clubVoucherOrder.create({
      data: {
        voucherCode: legacyCode,
        storeId: env.storeId,
        userId: env.clubUserId,
        productId: legacyProduct.id,
        productName: legacyProduct.name,
        productPrice: 8800,
        usage: 'space',
        orderNo: `S11LEGACYO${Date.now().toString(36)}`.toUpperCase(),
        originalAmountFen: 8800,
        paidAmountFen: 8800,
        status: 'pending',
        expiresAt: new Date(Date.now() + 86400_000),
        guestName: '老顾客',
        guestPhone: '13900139000',
      },
    });
    const legacyRead = await h.services.voucherRead.readVoucher(
      env.user,
      legacyCode,
      env.otherSpaceId,
    );
    expect(legacyRead.packageKind).toBe('none');
    expect(legacyRead.spacePackage).toBeUndefined();
    expect(legacyRead.billing).toMatchObject({
      billingMode: 'items',
      hourlyRateFen: null,
      autoCheckout: false,
    });
    const legacyOpened = await h.services.open.openSession(
      env.user,
      env.otherSpaceId,
      {
        billingMode: 'items',
        prepaidVoucherCode: legacyCode,
        prepaidVoucherPlatform: 'chunlibao',
        guestName: '老顾客',
        guestPhone: '13900139000',
      },
    );
    expect(legacyOpened.packageKind).toBeUndefined();
    const legacyBound = await prisma.clubVoucherOrder.findUniqueOrThrow({
      where: { id: legacyOrder.id },
    });
    expect(legacyBound).toMatchObject({
      status: 'used',
      usedSessionId: Number(legacyOpened.id),
    });
    expect(legacyBound.usedAt).not.toBeNull();

    // 第三方手工券：不走 purelyClub 券核销，保持原记录流程（不新增核销广播）
    const eventsBeforeThirdParty = h.calls.voucherStatusChanged.length;
    const thirdSpace = await createS11Space(
      prisma,
      env.storeId,
      env.spaceTypeId,
      {
        name: `${env.tag}-手工券空间`,
      },
    );
    const thirdPartyOpened = await h.services.open.openSession(
      env.user,
      thirdSpace.id,
      {
        billingMode: 'items',
        prepaidVoucherCode: 'MEITUAN-MANUAL-S11',
        prepaidVoucherPlatform: 'meituan',
        guestName: '手工券客人',
      },
    );
    const thirdPartySession = await prisma.spaceSession.findUniqueOrThrow({
      where: { id: Number(thirdPartyOpened.id) },
    });
    expect(thirdPartySession.voucherOrderId).toBeNull();
    expect(thirdPartySession.packageSpacePolicy).toBeNull();
    expect(thirdPartySession.prepaidVoucherCode).toBe('MEITUAN-MANUAL-S11');
    expect(thirdPartySession.prepaidVoucherPlatform).toBe('meituan');
    expect(h.calls.voucherStatusChanged.length).toBe(eventsBeforeThirdParty);

    // 餐饮券不得进空间开台（手工券入口同样拒绝且不落会话）
    const cateringProduct = await prisma.marketingProduct.create({
      data: {
        storeId: env.storeId,
        categoryId: env.categoryId,
        name: '餐饮券兼容',
        price: 6600,
        stock: 10,
        type: 'voucher',
        usage: 'scan_ordering',
        packageVersion: 1,
        validDays: 30,
      },
    });
    const cateringVersion = await prisma.marketingProductPackageVersion.create({
      data: {
        productId: cateringProduct.id,
        version: 1,
        usage: 'scan_ordering',
        packageName: '餐饮券兼容',
        validDays: 30,
        originalAmountFen: 8000,
      },
    });
    const cateringOrder = await prisma.clubVoucherOrder.create({
      data: {
        voucherCode: `S11CAT2${Date.now().toString(36)}`.toUpperCase(),
        storeId: env.storeId,
        userId: env.clubUserId,
        productId: cateringProduct.id,
        productName: '餐饮券兼容',
        productPrice: 6600,
        usage: 'scan_ordering',
        packageVersionId: cateringVersion.id,
        packageVersion: 1,
        packageName: '餐饮券兼容',
        orderNo: `S11CATO2${Date.now().toString(36)}`.toUpperCase(),
        originalAmountFen: 6600,
        paidAmountFen: 6600,
        status: 'pending',
        expiresAt: new Date(Date.now() + 86400_000),
      },
    });
    const fourthSpace = await createS11Space(
      prisma,
      env.storeId,
      env.spaceTypeId,
      {
        name: `${env.tag}-餐饮拒绝空间`,
      },
    );
    await expect(
      h.services.open.openSession(env.user, fourthSpace.id, {
        billingMode: 'items',
        prepaidVoucherCode: cateringOrder.voucherCode!,
        prepaidVoucherPlatform: 'chunlibao',
      }),
    ).rejects.toThrow(/餐饮套餐券/);
    expect(
      await prisma.spaceSession.count({ where: { spaceId: fourthSpace.id } }),
    ).toBe(0);
    expect(
      await prisma.clubVoucherOrder.findUniqueOrThrow({
        where: { id: cateringOrder.id },
      }),
    ).toMatchObject({
      status: 'pending',
      usedSessionId: null,
      usedScanOrderId: null,
    });
  });
});
