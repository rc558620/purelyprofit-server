/**
 * S11 验收用例真实库自动化（一）：用例 01/02/03/04/05/10
 *
 * 直接连接隔离 PostgreSQL（S11_DATABASE_URL，库名必须含 s11），
 * 使用真实营销/读券/开台/加单/换台/预览/结账服务与真实 Prisma，
 * 核对数据库持久化行、库存与流水、销售单、现金流、提成与护理档案。
 */
import {
  createS11Harness,
  createS11Prisma,
  type S11Harness,
} from './s11-space-package.harness';
import {
  buildSpacePackageInput,
  createS11CommissionService,
  createS11Product,
  createS11Space,
  createS11SpacePackageProduct,
  createS11StoreEnv,
  createS11Technician,
  createS11VoucherOrder,
} from './s11-space-package.fixtures';
import { calcSpacePackageFeeFen } from '../src/purely-profit/operations/spaces/space-session-package-settlement.shared';
import { assertSpacePackagePurchaseQuantity } from '../src/purely-club/voucher-orders/club-voucher-order-space-package.helper';
import { loadCurrentVoucherSpacePackageSnapshot } from '../src/purely-club/voucher-orders/club-voucher-order-space-package.helper';
import type { PrismaService } from '../src/prisma/prisma.service';
import type { OpenSpaceSessionDto } from '../src/purely-profit/operations/spaces/dto/space-session.dto';
import type {
  CheckoutSpaceSessionDto,
  CheckoutSpaceSessionPreviewDto,
} from '../src/purely-profit/operations/spaces/dto/space-session.dto';

jest.setTimeout(120_000);

const openViaRead = async (
  h: S11Harness,
  order: { id: number; voucherOrderId?: never; voucherCode: string | null },
  spaceId: number,
  extra: Partial<OpenSpaceSessionDto> = {},
) => {
  const read = await h.services.voucherRead.readVoucher(
    h.env.user,
    order.voucherCode ?? '',
    spaceId,
  );
  if (read.packageKind !== 'space_fixed' || !read.openQuoteVersion) {
    throw new Error('读券未返回空间套餐锁定信息');
  }
  const opened = await h.services.open.openSession(h.env.user, spaceId, {
    billingMode: read.billing!.billingMode as
      | 'items'
      | 'mixed'
      | 'timed'
      | 'countdown',
    ...(read.billing!.hourlyRateFen != null
      ? { hourlyRate: read.billing!.hourlyRateFen / 100 }
      : {}),
    voucherOrderId: order.id,
    openQuoteVersion: read.openQuoteVersion,
    idempotencyKey: `s11-open-${order.id}`,
    guestName: '张三',
    guestPhone: '13800138000',
    guestCount: 2,
    ...extra,
  });
  return { read, opened, sessionId: Number(opened.id) };
};

const previewAndCheckout = async (
  h: S11Harness,
  sessionId: number,
  options: {
    preview?: CheckoutSpaceSessionPreviewDto;
    paymentMethod?: CheckoutSpaceSessionDto['paymentMethod'];
    settlements?: CheckoutSpaceSessionDto['settlements'];
    expectedPayable?: number;
  } = {},
) => {
  const preview = await h.services.checkout.previewSpaceSessionCheckout(
    h.env.user,
    sessionId,
    options.preview ?? {},
  );
  const checkout = await h.services.checkout.checkoutSpaceSession(
    h.env.user,
    sessionId,
    {
      paymentMethod: options.paymentMethod ?? 'cash',
      lockId: preview.lockId,
      lockedAt: preview.lockedAt,
      expectedPayable: options.expectedPayable ?? preview.preview.totalAmount,
      ...(options.settlements ? { settlements: options.settlements } : {}),
    },
  );
  return { preview, checkout };
};

describe('S11 空间套餐真实库验收流程（01/02/03/04/05/10）', () => {
  let prisma: PrismaService;

  beforeAll(async () => {
    prisma = createS11Prisma();
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('01 酒吧免包房：读券无写入，开台各扣 20，现场收 0，套餐只计 398', async () => {
    const env = await createS11StoreEnv(prisma);
    const h = createS11Harness(prisma, env);
    const carlsberg = await createS11Product(prisma, env.storeId, {
      name: '嘉士伯',
      priceFen: 1100,
      costFen: 700,
      stock: 100,
    });
    const budweiser = await createS11Product(prisma, env.storeId, {
      name: '百威啤酒',
      priceFen: 1200,
      costFen: 800,
      stock: 100,
    });
    const product = await createS11SpacePackageProduct(prisma, env, {
      name: '欢聚套餐',
      priceYuan: 398,
      personCount: 4,
      spacePackage: buildSpacePackageInput({
        spacePolicy: 'waived',
        referenceSpacePrice: 100,
        lines: [
          { kind: 'goods', productId: carlsberg.id, quantity: 20 },
          { kind: 'goods', productId: budweiser.id, quantity: 20 },
        ],
      }),
    });
    const order = await createS11VoucherOrder(prisma, env, {
      productId: product.id,
      packageVersion: product.packageVersion,
      paidAmountFen: 39800,
      quantity: 1,
      personCount: 4,
    });

    // 第一次读券 + 取消：不产生任何写入
    const firstRead = await h.services.voucherRead.readVoucher(
      env.user,
      order.voucherCode!,
      env.spaceId,
    );
    expect(firstRead.packageKind).toBe('space_fixed');
    expect(firstRead.billing).toMatchObject({
      billingMode: 'items',
      hourlyRateFen: null,
      countdownMinutes: null,
      autoCheckout: false,
    });
    expect(firstRead.faceAmountFen).toBe(39800);
    expect(firstRead.voucherOrderId).toBe(order.id);
    expect(firstRead.spacePackage?.lines).toHaveLength(2);
    expect(firstRead.applicability?.applicable).toBe(true);
    expect(firstRead.feasibility?.feasible).toBe(true);
    expect(firstRead.openQuoteVersion).toMatch(/^spq1_/);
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
    ).toMatchObject({ status: 'pending', usedSessionId: null, usedAt: null });

    // 再次读取并开台
    const { opened, sessionId } = await openViaRead(h, order, env.spaceId);
    expect(opened.packageKind).toBe('space_fixed');
    expect(opened.package?.spacePolicy).toBe('waived');
    expect(opened.package?.paidAmountFen).toBe(39800);
    expect(opened.package?.items.map((item) => item.productName)).toEqual([
      '嘉士伯',
      '百威啤酒',
    ]);

    const session = await prisma.spaceSession.findUniqueOrThrow({
      where: { id: sessionId },
    });
    expect(session).toMatchObject({
      status: 'active',
      billingMode: 'items',
      autoCheckout: false,
      voucherOrderId: order.id,
      packageSpacePolicy: 'waived',
      packagePaidAmountFen: 39800,
      packageCostFen: 30000,
    });
    expect(session.hourlyRate).toBeNull();
    expect(session.prepaidAmount).toBeNull();

    // 券最终绑定：used + 会话/门店/操作人；未自核销故 verifyAt 保持 null
    const bound = await prisma.clubVoucherOrder.findUniqueOrThrow({
      where: { id: order.id },
    });
    expect(bound.status).toBe('used');
    expect(bound.usedSessionId).toBe(sessionId);
    expect(bound.usedStoreId).toBe(env.storeId);
    expect(bound.usedAt).not.toBeNull();
    expect(bound.verifyAt).toBeNull();
    expect(bound.usedByStaffId).toBe(env.ownerStaffId);

    // 各扣 20；无其他商品/服务/空间扣减；流水关联会话、待结账回填销售单
    expect(
      (await prisma.product.findUniqueOrThrow({ where: { id: carlsberg.id } }))
        .stock,
    ).toBe(80);
    expect(
      (await prisma.product.findUniqueOrThrow({ where: { id: budweiser.id } }))
        .stock,
    ).toBe(80);
    const openLogs = await prisma.inventoryAdjustmentLog.findMany({
      where: { storeId: env.storeId },
      orderBy: { id: 'asc' },
    });
    expect(openLogs).toHaveLength(2);
    expect(
      openLogs.map((log) => [log.productName, log.delta, log.afterStock]),
    ).toEqual([
      ['嘉士伯', -20, 80],
      ['百威啤酒', -20, 80],
    ]);
    for (const log of openLogs) {
      expect(log.relatedSpaceSessionId).toBe(sessionId);
      expect(log.saleOrderId).toBeNull();
      expect(log.note).toContain(order.orderNo);
    }
    const packageItems = await prisma.spaceSessionPackageItem.findMany({
      where: { sessionId },
      orderBy: { sortOrder: 'asc' },
    });
    expect(packageItems).toHaveLength(2);
    expect(packageItems.map((item) => item.totalQuantity)).toEqual([20, 20]);

    // 任意正常时长无加购：预览/结账现场应收 0，套餐只计 398
    const { preview, checkout } = await previewAndCheckout(h, sessionId);
    expect(preview.preview).toMatchObject({
      timeCost: 0,
      itemsCost: 0,
      packageConsumption: 398,
      totalAmount: 0,
    });
    expect(checkout.salesOrder).toMatchObject({
      totalRevenue: 398,
      totalProfit: 98,
      // 零应收套餐按 b364b7d4 口径统一归一为团购套餐已付，避免显示成现金收款
      paymentMethod: 'groupon_voucher',
    });
    const saleOrder = await prisma.saleOrder.findUniqueOrThrow({
      where: { id: Number(checkout.salesOrder.id) },
      include: { items: { orderBy: { id: 'asc' } } },
    });
    expect(saleOrder.totalRevenue).toBe(39800);
    expect(saleOrder.totalProfit).toBe(9800);
    expect(
      saleOrder.items.map((item) => [
        item.productName,
        item.salePrice,
        item.profit,
        item.quantity,
      ]),
    ).toEqual([
      ['欢聚套餐（团购套餐）', 39800, 9800, 1],
      ['团购套餐已付', 39800, 39800, 1],
    ]);
    const settledSession = await prisma.spaceSession.findUniqueOrThrow({
      where: { id: sessionId },
    });
    expect(settledSession.status).toBe('settled');
    expect(settledSession.timeCost).toBe(0);
    expect(settledSession.saleOrderId).toBe(Number(checkout.salesOrder.id));
    // 现金流：仅平台口径的套餐已付 398，现场无现金收入
    const cashFlows = await prisma.financeCashFlowRecord.findMany({
      where: { storeId: env.storeId },
    });
    expect(cashFlows).toHaveLength(1);
    expect(cashFlows[0]).toMatchObject({
      amount: 39800,
      payment: 'platform',
      direction: 'income',
      category: 'sales',
    });
    expect(cashFlows[0].title).toContain('空间套餐已付');
    // 小票快照：套餐已含 + 已付，现场合计 0
    const receipt = checkout.receiptSnapshot;
    expect(receipt).not.toBeNull();
    expect(receipt).toMatchObject({
      packageName: '欢聚套餐',
      packagePaid: 398,
      totalAmount: 0,
    });
    expect(
      receipt?.packageItems?.map((item) => [item.name, item.quantity]),
    ).toEqual([
      ['嘉士伯', 20],
      ['百威啤酒', 20],
    ]);
    // 结账不再扣库存
    expect(
      (await prisma.product.findUniqueOrThrow({ where: { id: budweiser.id } }))
        .stock,
    ).toBe(80);
  });

  it('02 同款加点：套餐 20 与加购 2 分行，累计扣 22，现场收 24，消费合计 422', async () => {
    const env = await createS11StoreEnv(prisma);
    const h = createS11Harness(prisma, env);
    const carlsberg = await createS11Product(prisma, env.storeId, {
      name: '嘉士伯',
      priceFen: 1100,
      costFen: 700,
      stock: 100,
    });
    const budweiser = await createS11Product(prisma, env.storeId, {
      name: '百威啤酒',
      priceFen: 1200,
      costFen: 800,
      stock: 100,
    });
    const product = await createS11SpacePackageProduct(prisma, env, {
      name: '欢聚套餐',
      priceYuan: 398,
      personCount: 4,
      spacePackage: buildSpacePackageInput({
        spacePolicy: 'waived',
        lines: [
          { kind: 'goods', productId: carlsberg.id, quantity: 20 },
          { kind: 'goods', productId: budweiser.id, quantity: 20 },
        ],
      }),
    });
    const order = await createS11VoucherOrder(prisma, env, {
      productId: product.id,
      packageVersion: product.packageVersion,
      paidAmountFen: 39800,
      quantity: 1,
      personCount: 4,
    });
    const { sessionId } = await openViaRead(h, order, env.spaceId);

    // 开台后加购百威 2 瓶（服务端库存模式）
    await h.services.write.addItemsToSession(
      env.user,
      sessionId,
      {
        items: [
          {
            productId: String(budweiser.id),
            productName: '百威啤酒',
            categoryName: '酒水',
            salePrice: 12,
            profit: 4,
            quantity: 2,
          },
        ],
        inventorySyncMode: 'server',
      } as never,
      {
        ensureCanAccessStore: () => Promise.resolve(undefined),
        canAccessStoreWithPermission: () => Promise.resolve(true),
        findOperatorStaffIdForStore: () => Promise.resolve(env.ownerStaffId),
      },
    );
    // 套餐百威 20 与加购 2 分行存储（履约行与可变加购行物理隔离）
    const packageItemRows = await prisma.spaceSessionPackageItem.findMany({
      where: { sessionId },
    });
    expect(
      packageItemRows.find((row) => row.productId === budweiser.id)
        ?.totalQuantity,
    ).toBe(20);
    const addRows = await prisma.spaceSessionItem.findMany({
      where: { sessionId },
    });
    expect(
      addRows.filter((row) => row.productId === String(budweiser.id)),
    ).toHaveLength(1);
    expect(
      addRows.find((row) => row.productId === String(budweiser.id))?.quantity,
    ).toBe(2);
    // 百威累计扣 22
    expect(
      (await prisma.product.findUniqueOrThrow({ where: { id: budweiser.id } }))
        .stock,
    ).toBe(78);

    const { preview, checkout } = await previewAndCheckout(h, sessionId);
    expect(preview.preview).toMatchObject({
      timeCost: 0,
      itemsCost: 24,
      packageConsumption: 398,
      totalAmount: 24,
    });
    expect(checkout.salesOrder).toMatchObject({
      totalRevenue: 422,
      totalProfit: 106,
    });
    const saleOrder = await prisma.saleOrder.findUniqueOrThrow({
      where: { id: Number(checkout.salesOrder.id) },
      include: { items: { orderBy: { id: 'asc' } } },
    });
    expect(saleOrder.totalRevenue).toBe(42200);
    expect(saleOrder.totalProfit).toBe(10600);
    expect(
      saleOrder.items.map((item) => [
        item.productName,
        item.salePrice,
        item.quantity,
      ]),
    ).toEqual([
      ['百威啤酒', 1200, 2],
      ['欢聚套餐（团购套餐）', 39800, 1],
      ['团购套餐已付', 39800, 1],
    ]);
    // 现金流：平台 398 + 现场 24（cash）分列
    const cashFlows = await prisma.financeCashFlowRecord.findMany({
      where: { storeId: env.storeId },
      orderBy: { id: 'asc' },
    });
    expect(
      cashFlows.map((flow) => [flow.amount, flow.payment, flow.title]),
    ).toEqual([
      [39800, 'platform', expect.stringContaining('空间套餐已付')],
      [2400, 'cash', expect.stringContaining('销售收入')],
    ]);
    // 结账回填全部流水 saleOrderId，且不再扣库存
    const logs = await prisma.inventoryAdjustmentLog.findMany({
      where: { storeId: env.storeId },
    });
    expect(logs.every((log) => log.saleOrderId === saleOrder.id)).toBe(true);
    expect(logs.filter((log) => log.productId === budweiser.id)).toHaveLength(
      2,
    );
    expect(
      (await prisma.product.findUniqueOrThrow({ where: { id: budweiser.id } }))
        .stock,
    ).toBe(78);
    // 小票分组：套餐已含 / 额外消费，合计 24
    expect(checkout.receiptSnapshot).toMatchObject({
      packagePaid: 398,
      totalAmount: 24,
    });
    expect(
      checkout.receiptSnapshot?.items.map((item) => [item.name, item.quantity]),
    ).toEqual([['百威啤酒', 2]]);
  });

  it('03 含时：毫秒边界向上取整，210 分钟+加购 24 应收 54，换台不重置', async () => {
    // 纯计算边界（冻结口径）：179:59 / 180:00 / 180:00.001 / 210:00
    const base = {
      policy: 'included_minutes' as const,
      includedMinutes: 180,
      hourlyRateFen: 6000,
    };
    expect(
      calcSpacePackageFeeFen({
        ...base,
        startTimeMs: 0,
        checkoutAtMs: 179 * 60000 + 59000,
      }),
    ).toEqual({ chargedMinutes: 0, feeFen: 0 });
    expect(
      calcSpacePackageFeeFen({
        ...base,
        startTimeMs: 0,
        checkoutAtMs: 180 * 60000,
      }),
    ).toEqual({ chargedMinutes: 0, feeFen: 0 });
    expect(
      calcSpacePackageFeeFen({
        ...base,
        startTimeMs: 0,
        checkoutAtMs: 180 * 60000 + 1,
      }),
    ).toEqual({ chargedMinutes: 1, feeFen: 100 });
    expect(
      calcSpacePackageFeeFen({
        ...base,
        startTimeMs: 0,
        checkoutAtMs: 210 * 60000,
      }),
    ).toEqual({ chargedMinutes: 30, feeFen: 3000 });

    const env = await createS11StoreEnv(prisma);
    const h = createS11Harness(prisma, env);
    // 同类型第二空间（换台目标）
    const targetSpace = await createS11Space(
      prisma,
      env.storeId,
      env.spaceTypeId,
      {
        name: `${env.tag}-A02`,
        capacity: 6,
      },
    );
    const fruit = await createS11Product(prisma, env.storeId, {
      name: '果盘',
      priceFen: 2000,
      costFen: 800,
      stock: 50,
      unit: '份',
    });
    const snack = await createS11Product(prisma, env.storeId, {
      name: '零食拼盘',
      priceFen: 1200,
      costFen: 400,
      stock: 50,
      unit: '份',
    });
    const product = await createS11SpacePackageProduct(prisma, env, {
      name: '欢唱套餐',
      priceYuan: 35,
      personCount: 4,
      spacePackage: buildSpacePackageInput({
        spacePolicy: 'included_minutes',
        includedMinutes: 180,
        hourlyRate: 60,
        referenceSpacePrice: 100,
        lines: [
          { kind: 'goods', productId: fruit.id, quantity: 1 },
          { kind: 'goods', productId: snack.id, quantity: 1 },
        ],
      }),
    });
    const order = await createS11VoucherOrder(prisma, env, {
      productId: product.id,
      packageVersion: product.packageVersion,
      paidAmountFen: 3500,
      quantity: 1,
      personCount: 4,
    });
    const { opened, sessionId } = await openViaRead(h, order, env.spaceId);
    expect(opened.package?.spacePolicy).toBe('included_minutes');
    expect(opened.package?.includedMinutes).toBe(180);
    expect(opened.billingMode).toBe('mixed');

    // 加购百威类商品 2 件 × 12 元 = 24 元
    const beer = await createS11Product(prisma, env.storeId, {
      name: '百威啤酒',
      priceFen: 1200,
      costFen: 800,
      stock: 50,
    });
    await h.services.write.addItemsToSession(
      env.user,
      sessionId,
      {
        items: [
          {
            productId: String(beer.id),
            productName: '百威啤酒',
            categoryName: '酒水',
            salePrice: 12,
            profit: 4,
            quantity: 2,
          },
        ],
        inventorySyncMode: 'server',
      } as never,
      {
        ensureCanAccessStore: () => Promise.resolve(undefined),
        canAccessStoreWithPermission: () => Promise.resolve(true),
        findOperatorStaffIdForStore: () => Promise.resolve(env.ownerStaffId),
      },
    );

    // 把开台时刻拨到约 209 分 58 秒前，预览应精确按 30 分钟超时计 30 元 + 加购 24 = 54
    const adjustedStart = new Date(Date.now() - (210 * 60000 - 2000));
    await prisma.spaceSession.update({
      where: { id: sessionId },
      data: { startTime: adjustedStart },
    });

    // 换台：起算时间/权益/明细/库存均不变，仅改 spaceId
    const beforeTransfer = await prisma.spaceSession.findUniqueOrThrow({
      where: { id: sessionId },
    });
    const stockBeforeTransfer = (
      await prisma.product.findUniqueOrThrow({ where: { id: fruit.id } })
    ).stock;
    const transferred = await h.services.transfer.transferSession(
      env.user,
      sessionId,
      { targetSpaceId: targetSpace.id },
    );
    expect(Number(transferred.session.spaceId)).toBe(targetSpace.id);
    const afterTransfer = await prisma.spaceSession.findUniqueOrThrow({
      where: { id: sessionId },
    });
    expect(afterTransfer.startTime.getTime()).toBe(
      beforeTransfer.startTime.getTime(),
    );
    expect(afterTransfer.spaceId).toBe(targetSpace.id);
    expect(afterTransfer.voucherOrderId).toBe(order.id);
    expect(afterTransfer.packageSpacePolicy).toBe('included_minutes');
    expect(
      (await prisma.product.findUniqueOrThrow({ where: { id: fruit.id } }))
        .stock,
    ).toBe(stockBeforeTransfer);

    const { preview, checkout } = await previewAndCheckout(h, sessionId);
    expect(preview.preview.timeCost).toBe(30);
    expect(preview.preview.itemsCost).toBe(24);
    expect(preview.preview.packageConsumption).toBe(35);
    expect(preview.preview.totalAmount).toBe(54);
    expect(checkout.salesOrder).toMatchObject({
      totalRevenue: 89, // 套餐 35 + 空间费 30 + 加购 24
      totalProfit: expect.any(Number),
    });
    const saleOrder = await prisma.saleOrder.findUniqueOrThrow({
      where: { id: Number(checkout.salesOrder.id) },
      include: { items: { orderBy: { id: 'asc' } } },
    });
    expect(
      saleOrder.items.map((item) => [item.productName, item.salePrice]),
    ).toEqual([
      ['空间费用（超时 30分钟）', 3000],
      ['百威啤酒', 1200],
      ['欢唱套餐（团购套餐）', 3500],
      ['团购套餐已付', 3500],
    ]);
    const cashFlows = await prisma.financeCashFlowRecord.findMany({
      where: { storeId: env.storeId },
      orderBy: { id: 'asc' },
    });
    expect(cashFlows.map((flow) => [flow.amount, flow.payment])).toEqual([
      [3500, 'platform'],
      [5400, 'cash'],
    ]);
  });

  it('04 纯服务：无实物出库，三项履约详情可追溯，提成按配置结账一次，护理档案可追溯', async () => {
    const env = await createS11StoreEnv(prisma, { memberCareEnabled: true });
    const h = createS11Harness(prisma, env);
    await prisma.marketingCustomer.create({
      data: { storeId: env.storeId, name: '张三', phone: '13800138000' },
    });
    const techA = await createS11Technician(prisma, env.storeId, {
      name: '王强',
    });
    const techB = await createS11Technician(prisma, env.storeId, {
      name: '李丽',
    });
    const cZhenjiu = await createS11CommissionService(prisma, env.storeId, {
      name: '针灸',
      defaultCommissionFen: 1000,
    });
    const cAijiu = await createS11CommissionService(prisma, env.storeId, {
      name: '艾灸',
      defaultCommissionFen: 800,
    });
    const cAnmo = await createS11CommissionService(prisma, env.storeId, {
      name: '按摩',
      defaultCommissionFen: 1200,
      overrides: [{ technicianId: techA.id, commission: 1500 }],
    });
    const product = await createS11SpacePackageProduct(prisma, env, {
      name: '理疗套餐',
      priceYuan: 199,
      personCount: 1,
      spacePackage: buildSpacePackageInput({
        spacePolicy: 'no_fee',
        lines: [
          {
            kind: 'service',
            name: '针灸',
            unit: '次',
            quantity: 1,
            referencePrice: 100,
            serviceMinutes: 45,
            commissionServiceId: cZhenjiu.id,
          },
          {
            kind: 'service',
            name: '艾灸',
            unit: '次',
            quantity: 1,
            referencePrice: 80,
            serviceMinutes: 30,
            commissionServiceId: cAijiu.id,
          },
          {
            kind: 'service',
            name: '按摩',
            unit: '次',
            quantity: 1,
            referencePrice: 120,
            serviceMinutes: 40,
            commissionServiceId: cAnmo.id,
          },
        ],
      }),
    });
    const order = await createS11VoucherOrder(prisma, env, {
      productId: product.id,
      packageVersion: product.packageVersion,
      paidAmountFen: 19900,
      quantity: 1,
      personCount: 1,
    });
    const lineIds = order.spacePackageLines.map((line) => line.id);
    const { opened, sessionId } = await openViaRead(h, order, env.spaceId, {
      packageServiceAssignments: [
        { lineId: lineIds[0], technicianId: techA.id, times: 1 },
        { lineId: lineIds[1], technicianId: techB.id, times: 1 },
        { lineId: lineIds[2], technicianId: techA.id, times: 1 },
      ],
    });
    expect(opened.package?.items.map((item) => item.kind)).toEqual([
      'service',
      'service',
      'service',
    ]);
    expect(opened.package?.items[0].assignments).toEqual([
      { technicianId: techA.id, technicianName: '王强', times: 1 },
    ]);
    // 无实物出库
    expect(
      await prisma.inventoryAdjustmentLog.count({
        where: { storeId: env.storeId },
      }),
    ).toBe(0);
    const assignments =
      await prisma.spaceSessionPackageServiceAssignment.findMany({
        where: { packageItem: { sessionId } },
      });
    expect(assignments).toHaveLength(3);

    const { preview, checkout } = await previewAndCheckout(h, sessionId);
    expect(preview.preview).toMatchObject({
      timeCost: 0,
      itemsCost: 0,
      packageConsumption: 199,
      totalAmount: 0,
    });
    expect(checkout.salesOrder).toMatchObject({
      totalRevenue: 199,
      totalProfit: 199,
    });
    // 提成：按履约行+技师聚合，每技师一条，金额按配置只结一次
    const commissionRecords = await prisma.commissionRecord.findMany({
      where: { sessionId },
      orderBy: { technicianId: 'asc' },
    });
    expect(commissionRecords).toHaveLength(2);
    const recordA = commissionRecords.find(
      (row) => row.technicianId === techA.id,
    );
    const recordB = commissionRecords.find(
      (row) => row.technicianId === techB.id,
    );
    expect(recordA).toMatchObject({
      technicianName: '王强',
      commission: 2500, // 针灸 1000 + 按摩覆盖 1500
      serviceNames: ['针灸', '按摩'],
      serviceCommissions: [1000, 1500],
      status: 'settled',
    });
    expect(recordB).toMatchObject({
      technicianName: '李丽',
      commission: 800,
      serviceNames: ['艾灸'],
      serviceCommissions: [800],
      status: 'settled',
    });
    const settledWithAssignments = await prisma.spaceSession.findUniqueOrThrow({
      where: { id: sessionId },
    });
    expect(settledWithAssignments.commissionAssignments).toEqual([
      expect.objectContaining({
        technicianId: techA.id,
        commission: 2500,
        serviceQuantities: [1, 1],
      }),
      expect.objectContaining({
        technicianId: techB.id,
        commission: 800,
        serviceQuantities: [1],
      }),
    ]);
    // 护理档案：仅真实服务项目与技师名，不写套餐名/酒水/台位费
    const careRecord = await prisma.careRecord.findUniqueOrThrow({
      where: { sessionId },
    });
    expect(careRecord.serviceName).toBe('针灸、艾灸、按摩');
    expect(careRecord.technicianName).toBe('王强、李丽');
    expect(careRecord.amountCents).toBe(19900);
    expect(careRecord.storeId).toBe(env.storeId);

    // 无提成配置/未分配也可正常完成
    const env2 = await createS11StoreEnv(prisma);
    const h2 = createS11Harness(prisma, env2);
    const plainProduct = await createS11SpacePackageProduct(prisma, env2, {
      name: '基础理疗',
      priceYuan: 99,
      personCount: 1,
      spacePackage: buildSpacePackageInput({
        spacePolicy: 'no_fee',
        lines: [
          {
            kind: 'service',
            name: '基础手法',
            unit: '次',
            quantity: 1,
            referencePrice: 100,
          },
        ],
      }),
    });
    const plainOrder = await createS11VoucherOrder(prisma, env2, {
      productId: plainProduct.id,
      packageVersion: plainProduct.packageVersion,
      paidAmountFen: 9900,
      quantity: 1,
      personCount: 1,
    });
    const plain = await openViaRead(h2, plainOrder, env2.spaceId);
    const plainCheckout = await previewAndCheckout(h2, plain.sessionId);
    expect(plainCheckout.preview.preview.totalAmount).toBe(0);
    expect(
      await prisma.commissionRecord.count({
        where: { sessionId: plain.sessionId },
      }),
    ).toBe(0);
    expect(
      await prisma.saleOrder.findUniqueOrThrow({
        where: { id: Number(plainCheckout.checkout.salesOrder.id) },
      }),
    ).toMatchObject({ totalRevenue: 9900, totalProfit: 9900 });
  });

  it('05 商品+服务买 2 份：只扣 2 瓶、服务 2 次同技师不重复计提、空间另计 30 分钟只收 30 元', async () => {
    const env = await createS11StoreEnv(prisma);
    const h = createS11Harness(prisma, env);
    const tech = await createS11Technician(prisma, env.storeId, {
      name: '王强',
    });
    const oil = await createS11Product(prisma, env.storeId, {
      name: '精油',
      priceFen: 10000,
      costFen: 6000,
      stock: 10,
    });
    const cTuina = await createS11CommissionService(prisma, env.storeId, {
      name: '推拿',
      defaultCommissionFen: 1500,
    });
    const product = await createS11SpacePackageProduct(prisma, env, {
      name: '精油推拿套餐',
      priceYuan: 158,
      personCount: 1,
      spacePackage: buildSpacePackageInput({
        spacePolicy: 'separately_timed',
        hourlyRate: 60,
        lines: [
          { kind: 'goods', productId: oil.id, quantity: 1 },
          {
            kind: 'service',
            name: '推拿',
            unit: '次',
            quantity: 1,
            referencePrice: 80,
            serviceMinutes: 60,
            commissionServiceId: cTuina.id,
          },
        ],
      }),
    });
    const snapshot = await loadCurrentVoucherSpacePackageSnapshot(
      prisma,
      product.id,
      product.packageVersion,
    );
    expect(snapshot).not.toBeNull();
    // 空间另计允许买多份；受限的 waived/included_minutes 每单限购 1 份
    expect(() =>
      assertSpacePackagePurchaseQuantity(snapshot!, 2),
    ).not.toThrow();
    const waivedSnapshot = { ...snapshot!, spacePolicy: 'waived' as const };
    expect(() => assertSpacePackagePurchaseQuantity(waivedSnapshot, 2)).toThrow(
      /限购 1 份/,
    );
    const includedSnapshot = {
      ...snapshot!,
      spacePolicy: 'included_minutes' as const,
      includedMinutes: 60,
    };
    expect(() =>
      assertSpacePackagePurchaseQuantity(includedSnapshot, 2),
    ).toThrow(/限购 1 份/);

    // 购买 2 份：实付 316 元，精油 2 瓶、服务 2 次
    const order = await createS11VoucherOrder(prisma, env, {
      productId: product.id,
      packageVersion: product.packageVersion,
      paidAmountFen: 31600,
      quantity: 2,
      personCount: 1,
    });
    expect(order.spacePackageLines.map((line) => line.totalQuantity)).toEqual([
      2, 2,
    ]);
    const serviceLine = order.spacePackageLines.find(
      (line) => line.kind === 'service',
    )!;
    const { opened, sessionId } = await openViaRead(h, order, env.spaceId, {
      packageServiceAssignments: [
        { lineId: serviceLine.id, technicianId: tech.id, times: 2 },
      ],
    });
    expect(opened.package?.items.map((item) => item.totalQuantity)).toEqual([
      2, 2,
    ]);
    expect(
      (await prisma.product.findUniqueOrThrow({ where: { id: oil.id } })).stock,
    ).toBe(8);
    const logs = await prisma.inventoryAdjustmentLog.findMany({
      where: { storeId: env.storeId },
    });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      productId: oil.id,
      delta: -2,
      afterStock: 8,
    });

    // 使用 30 分钟：空间另计 60 元/小时 → 30 元
    await prisma.spaceSession.update({
      where: { id: sessionId },
      data: {
        startTime: new Date(Date.now() - (30 * 60000 - 3000)),
      },
    });
    const { preview, checkout } = await previewAndCheckout(h, sessionId);
    expect(preview.preview).toMatchObject({
      timeCost: 30,
      itemsCost: 0,
      packageConsumption: 316,
      totalAmount: 30,
    });
    const saleOrder = await prisma.saleOrder.findUniqueOrThrow({
      where: { id: Number(checkout.salesOrder.id) },
    });
    // 营业额 = 套餐 316 + 空间费 30；利润 = 316 - 120(精油成本) + 30
    expect(saleOrder).toMatchObject({
      totalRevenue: 34600,
      totalProfit: 22600,
    });
    // 同技师做 2 次且不多计：一条提成记录、次数 2、金额 3000 分
    const commissions = await prisma.commissionRecord.findMany({
      where: { sessionId },
    });
    expect(commissions).toHaveLength(1);
    expect(commissions[0]).toMatchObject({
      technicianId: tech.id,
      technicianName: '王强',
      commission: 3000,
      serviceNames: ['推拿'],
      serviceCommissions: [3000],
    });
    const sessionWithAssignments = await prisma.spaceSession.findUniqueOrThrow({
      where: { id: sessionId },
    });
    expect(sessionWithAssignments.commissionAssignments).toEqual([
      expect.objectContaining({
        technicianId: tech.id,
        commission: 3000,
        serviceQuantities: [2],
      }),
    ]);
    // 只有一条服务分配记录
    const assignments =
      await prisma.spaceSessionPackageServiceAssignment.findMany({
        where: { packageItem: { sessionId } },
      });
    expect(assignments).toHaveLength(1);
    expect(assignments[0].times).toBe(2);
  });

  it('10 计费边界：手工加购与自助已付同款并存、余额结尾款、加购后旧预览失效、唯一销售单', async () => {
    const env = await createS11StoreEnv(prisma);
    const h = createS11Harness(prisma, env);
    const customer = await prisma.marketingCustomer.create({
      data: {
        storeId: env.storeId,
        name: '张三',
        phone: '13800138000',
        balance: 10000,
      },
    });
    const beer = await createS11Product(prisma, env.storeId, {
      name: '百威啤酒',
      priceFen: 1200,
      costFen: 800,
      stock: 100,
    });
    const product = await createS11SpacePackageProduct(prisma, env, {
      name: '欢聚套餐',
      priceYuan: 198,
      personCount: 4,
      spacePackage: buildSpacePackageInput({
        spacePolicy: 'waived',
        lines: [{ kind: 'goods', productId: beer.id, quantity: 20 }],
      }),
    });
    const order = await createS11VoucherOrder(prisma, env, {
      productId: product.id,
      packageVersion: product.packageVersion,
      paidAmountFen: 19800,
      quantity: 1,
      personCount: 4,
    });
    const { sessionId } = await openViaRead(h, order, env.spaceId, {
      customerId: customer.id,
    });

    // 手工加购 2 瓶
    const addBeer = async (quantity: number) =>
      h.services.write.addItemsToSession(
        env.user,
        sessionId,
        {
          items: [
            {
              productId: String(beer.id),
              productName: '百威啤酒',
              categoryName: '酒水',
              salePrice: 12,
              profit: 4,
              quantity,
            },
          ],
          inventorySyncMode: 'server',
        } as never,
        {
          ensureCanAccessStore: () => Promise.resolve(undefined),
          canAccessStoreWithPermission: () => Promise.resolve(true),
          findOperatorStaffIdForStore: () => Promise.resolve(env.ownerStaffId),
        },
      );
    await addBeer(2);
    // 模拟会员自助下单已在线支付的同款百威 2 瓶（独立来源行，不合并、不重复收费）
    const sessionBefore = await prisma.spaceSession.findUniqueOrThrow({
      where: { id: sessionId },
    });
    const existingAdd = await prisma.spaceSessionItem.findFirstOrThrow({
      where: { sessionId },
    });
    expect(existingAdd.productId).toBe(String(beer.id));
    await prisma.spaceSessionItem.create({
      data: {
        sessionId,
        productId: String(beer.id),
        productName: '百威啤酒',
        categoryName: '酒水',
        salePrice: 1200,
        profit: 400,
        quantity: 2,
        sortOrder: 99,
        sourceType: 'member_self_order',
        sourceChannel: 'wechat',
        sourceOrderNo: `SELF-${env.tag}`,
        sourceOrderItemId: 1,
      },
    });
    // 会话内容已变：先刷新 updatedAt 后做首次预览
    await prisma.spaceSession.update({
      where: { id: sessionId },
      data: { updatedAt: new Date() },
    });
    void sessionBefore;
    const firstPreview = await h.services.checkout.previewSpaceSessionCheckout(
      env.user,
      sessionId,
      {},
    );
    expect(firstPreview.preview).toMatchObject({
      itemsCost: 48, // 手工 24 + 自助 24
      selfOrderDeduction: 24,
      packageConsumption: 198,
      totalAmount: 24, // 只收未付的手工加购
    });
    // 预览后又加购 1 瓶：旧锁单必须失效
    await addBeer(1);
    await expect(
      h.services.checkout.checkoutSpaceSession(env.user, sessionId, {
        paymentMethod: 'cash',
        lockId: firstPreview.lockId,
        lockedAt: firstPreview.lockedAt,
        expectedPayable: firstPreview.preview.totalAmount,
      }),
    ).rejects.toThrow(/会话内容已变化|请重新预览/);

    // 重新预览：手工 3 瓶 = 36 元；余额支付全部 36 元
    const secondPreview = await h.services.checkout.previewSpaceSessionCheckout(
      env.user,
      sessionId,
      {},
    );
    expect(secondPreview.preview).toMatchObject({
      itemsCost: 60,
      selfOrderDeduction: 24,
      totalAmount: 36,
    });
    const checkout = await h.services.checkout.checkoutSpaceSession(
      env.user,
      sessionId,
      {
        paymentMethod: 'cash',
        lockId: secondPreview.lockId,
        lockedAt: secondPreview.lockedAt,
        expectedPayable: 0,
        settlements: [
          {
            kind: 'balance',
            target: 'total',
            assetId: String(customer.id),
            amount: 36,
          },
        ],
      },
    );
    // 余额只扣一次 36 元
    expect(
      (
        await prisma.marketingCustomer.findUniqueOrThrow({
          where: { id: customer.id },
        })
      ).balance,
    ).toBe(6400);
    const saleOrder = await prisma.saleOrder.findUniqueOrThrow({
      where: { id: Number(checkout.salesOrder.id) },
      include: { items: { orderBy: { id: 'asc' } } },
    });
    expect(saleOrder).toMatchObject({
      totalRevenue: 23400, // 套餐 198 + 手工加购 36（自助已付 24 由抵扣行相消）
      totalProfit: 5000, // 198-160(套餐成本) + 3×(12-8)(手工加购利润)
      balancePaidAmount: 3600,
      paymentMethod: 'cash',
    });
    // 销售明细：手工加购/自助已付/自助抵扣行/套餐父行与已付行齐全，套餐内容不丢失
    expect(
      saleOrder.items.map((item) => [
        item.productName,
        item.salePrice,
        item.quantity,
      ]),
    ).toEqual([
      ['百威啤酒', 1200, 3],
      ['百威啤酒', 1200, 2],
      ['百威啤酒 · 自助下单抵扣', 2400, 1],
      ['欢聚套餐（团购套餐）', 19800, 1],
      ['团购套餐已付', 19800, 1],
    ]);
    // 套餐履约行仍在、无重复扣库存（结账不扣）
    expect(
      await prisma.spaceSessionPackageItem.count({ where: { sessionId } }),
    ).toBe(1);
    expect(
      (await prisma.product.findUniqueOrThrow({ where: { id: beer.id } }))
        .stock,
    ).toBe(77); // 100 - 20(套餐) - 2(手工首次) - 1(手工二次) = 77；自助行未在本会话扣
    // 重复结账：唯一销售单
    await expect(
      h.services.checkout.checkoutSpaceSession(env.user, sessionId, {
        paymentMethod: 'cash',
        lockId: secondPreview.lockId,
        lockedAt: secondPreview.lockedAt,
        expectedPayable: 0,
      }),
    ).rejects.toThrow(/已结账/);
    expect(
      await prisma.saleOrder.count({
        where: { spaceSession: { id: sessionId } },
      }),
    ).toBe(1);
    // 现金流：平台套餐已付 198 落 platform；现场未付手工加购 36 由余额支付，
    // 不是门店现场现金流水。会员自助已付 24 元已在线支付，不重复计入本班现金流。
    const cashFlows = await prisma.financeCashFlowRecord.findMany({
      where: { storeId: env.storeId },
      orderBy: { id: 'asc' },
    });
    expect(cashFlows.map((flow) => [flow.amount, flow.payment])).toEqual([
      [19800, 'platform'],
    ]);
    expect(saleOrder.balancePaidAmount).toBe(3600);
    expect(
      cashFlows.reduce((sum, flow) => sum + flow.amount, 0) +
        saleOrder.balancePaidAmount,
    ).toBe(saleOrder.totalRevenue);
    // 小票快照：套餐已含 + 额外消费，合计 36
    expect(checkout.receiptSnapshot).toMatchObject({
      packagePaid: 198,
      totalAmount: 36,
    });
    expect(
      checkout.receiptSnapshot?.packageItems?.map((item) => item.name),
    ).toEqual(['百威啤酒']);
    // 看板今日已结账统计：仍按同一销售单口径聚合，不重复计入套餐已付
    const settledStats =
      await h.services.dashboardSummary.buildTodaySettledSessionStats(
        env.storeId,
      );
    expect(settledStats).toMatchObject({
      todaySettled: 1,
      todayRevenue: 234,
    });
  });
});
