/**
 * S11 验收用例真实库自动化（二）：用例 06 快照与报价、07 缺货与回滚
 */
import {
  createS11Harness,
  createS11Prisma,
  previewAndCheckoutSession,
  readVoucherAndOpen,
} from './s11-space-package.harness';
import {
  buildSpacePackageInput,
  createS11Product,
  createS11Space,
  createS11SpacePackageProduct,
  createS11StoreEnv,
  createS11VoucherOrder,
  updateS11SpacePackageProduct,
} from './s11-space-package.fixtures';
import {
  buildVoucherOrderQuoteVersion,
  assertVoucherOrderQuoteVersion,
} from '../src/purely-club/voucher-orders/club-voucher-order-quote.helper';
import type { PrismaService } from '../src/prisma/prisma.service';

jest.setTimeout(120_000);

describe('S11 空间套餐真实库验收：快照与回滚（06/07）', () => {
  let prisma: PrismaService;

  beforeAll(async () => {
    prisma = createS11Prisma();
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('06 快照与报价：改模板后旧报价失效、已售按原版履约、历史券不串版本、下架仍可履约', async () => {
    const env = await createS11StoreEnv(prisma);
    const h = createS11Harness(prisma, env);
    const drinkA = await createS11Product(prisma, env.storeId, {
      name: '饮品A',
      priceFen: 2000,
      costFen: 800,
      stock: 100,
    });
    const drinkB = await createS11Product(prisma, env.storeId, {
      name: '精酿B',
      priceFen: 3000,
      costFen: 1200,
      stock: 100,
    });
    const product = await createS11SpacePackageProduct(prisma, env, {
      name: '旧版套餐',
      priceYuan: 35,
      personCount: 2,
      validDays: 30,
      spacePackage: buildSpacePackageInput({
        spacePolicy: 'waived',
        usageNotes: '旧版说明',
        lines: [{ kind: 'goods', productId: drinkA.id, quantity: 2 }],
      }),
    });
    const v1Version =
      await prisma.marketingProductPackageVersion.findFirstOrThrow({
        where: { productId: product.id, version: 1 },
      });

    // 购券冻结 v1
    const orderV1 = await createS11VoucherOrder(prisma, env, {
      productId: product.id,
      packageVersion: 1,
      paidAmountFen: 3500,
      quantity: 1,
      personCount: 2,
    });
    // 另一张 v1 券用于「商品下架后已售券仍可履约」
    const orderV1b = await createS11VoucherOrder(prisma, env, {
      productId: product.id,
      packageVersion: 1,
      paidAmountFen: 3500,
      quantity: 1,
      personCount: 2,
    });
    expect(orderV1.packageVersionId).toBe(v1Version.id);

    // 改内容/名称/售价/人数/有效期/费用规则/成本 → 生成不可变版本 2
    const newVersion = await updateS11SpacePackageProduct(
      prisma,
      env,
      product.id,
      {
        name: '新版套餐',
        price: 25,
        personCount: 3,
        validDays: 60,
        spacePackage: buildSpacePackageInput({
          spacePolicy: 'separately_timed',
          hourlyRate: 50,
          usageNotes: '新版说明',
          lines: [{ kind: 'goods', productId: drinkB.id, quantity: 2 }],
        }),
      },
    );
    expect(newVersion).toBe(2);
    const versions = await prisma.marketingProductPackageVersion.findMany({
      where: { productId: product.id },
      orderBy: { version: 'asc' },
      include: { spaceLines: { orderBy: { sortOrder: 'asc' } } },
    });
    expect(versions.map((row) => row.version)).toEqual([1, 2]);
    expect(versions[0]).toMatchObject({
      packageName: '旧版套餐',
      spacePolicy: 'waived',
      spaceHourlyRateFen: null,
    });
    expect(versions[1]).toMatchObject({
      packageName: '新版套餐',
      spacePolicy: 'separately_timed',
      spaceHourlyRateFen: 5000,
    });
    expect(versions[0].spaceLines[0].productId).toBe(drinkA.id);
    expect(versions[1].spaceLines[0].productId).toBe(drinkB.id);
    // 已售券冻结快照保持 v1，不被改版污染
    const orderV1After = await prisma.clubVoucherOrder.findUniqueOrThrow({
      where: { id: orderV1.id },
      include: { spacePackageLines: true },
    });
    expect(orderV1After.packageVersion).toBe(1);
    expect(orderV1After.spacePolicy).toBe('waived');
    expect(orderV1After.spacePackageLines[0].productId).toBe(drinkA.id);

    // 旧报价版本不能用于新版本下单（纯函数口径：版本变化 → 报价版本变化 → 旧报价被拒）
    const pricing = {
      originalAmountFen: 4000,
      discountAmountFen: 500,
      paidAmountFen: 3500,
      pointsDeductFen: 0,
      pointsUsed: 0,
      memberAmountFen: 4000,
      afterDiscountAmountFen: 3500,
      reduceFen: 0,
      reduceRules: [],
      promotionDiscountFen: 0,
      promotionType: null,
      promotionTag: null,
      discountRate: null,
      memberDiscountRate: null,
      memberWins: false,
    } as never;
    const oldQuote = buildVoucherOrderQuoteVersion({
      storeId: env.storeId,
      productId: product.id,
      productPrice: 3500,
      packageVersionId: v1Version.id,
      packageVersion: 1,
      quantity: 1,
      personCount: 2,
      usePoints: false,
      pricing,
    });
    const newQuote = buildVoucherOrderQuoteVersion({
      storeId: env.storeId,
      productId: product.id,
      productPrice: 3500,
      packageVersionId: versions[1].id,
      packageVersion: 2,
      quantity: 1,
      personCount: 2,
      usePoints: false,
      pricing,
    });
    expect(oldQuote).not.toBe(newQuote);
    expect(() => assertVoucherOrderQuoteVersion(oldQuote, newQuote)).toThrow(
      /商品价格或套餐已变化/,
    );

    // 已售 v1 券按原版履约：读券与开台都是 v1 权益，扣饮品A 2 份
    const v1Read = await h.services.voucherRead.readVoucher(
      env.user,
      orderV1.voucherCode!,
      env.spaceId,
    );
    expect(v1Read.spacePackage).toMatchObject({
      packageName: '旧版套餐',
      spacePolicy: 'waived',
      usageNotes: '旧版说明',
    });
    expect(v1Read.spacePackage?.lines.map((line) => line.productName)).toEqual([
      '饮品A',
    ]);
    expect(v1Read.billing).toMatchObject({
      billingMode: 'items',
      hourlyRateFen: null,
    });
    const openedV1 = await h.services.open.openSession(env.user, env.spaceId, {
      billingMode: v1Read.billing!.billingMode as 'items',
      voucherOrderId: orderV1.id,
      openQuoteVersion: v1Read.openQuoteVersion!,
      idempotencyKey: `s11-06-v1-${orderV1.id}`,
      guestCount: 2,
    });
    expect(openedV1.package?.packageName).toBe('旧版套餐');
    expect(openedV1.package?.spacePolicy).toBe('waived');
    expect(
      (await prisma.product.findUniqueOrThrow({ where: { id: drinkA.id } }))
        .stock,
    ).toBe(98);
    expect(
      (await prisma.product.findUniqueOrThrow({ where: { id: drinkB.id } }))
        .stock,
    ).toBe(100);

    // 新购券默认冻结新版 v2：读券/开台使用新版权益（另开空间）
    const spaceV2 = await createS11Space(prisma, env.storeId, env.spaceTypeId, {
      name: `${env.tag}-V2空间`,
    });
    const orderV2 = await createS11VoucherOrder(prisma, env, {
      productId: product.id,
      packageVersion: 2,
      paidAmountFen: 2500,
      quantity: 1,
      personCount: 3,
    });
    const v2Read = await h.services.voucherRead.readVoucher(
      env.user,
      orderV2.voucherCode!,
      spaceV2.id,
    );
    expect(v2Read.spacePackage).toMatchObject({
      packageName: '新版套餐',
      spacePolicy: 'separately_timed',
      hourlyRateFen: 5000,
    });
    expect(v2Read.spacePackage?.lines.map((line) => line.productName)).toEqual([
      '精酿B',
    ]);
    const openedV2 = await h.services.open.openSession(env.user, spaceV2.id, {
      billingMode: 'mixed',
      hourlyRate: 50,
      voucherOrderId: orderV2.id,
      openQuoteVersion: v2Read.openQuoteVersion!,
      idempotencyKey: `s11-06-v2-${orderV2.id}`,
      guestCount: 3,
    });
    expect(openedV2.package?.spacePolicy).toBe('separately_timed');
    expect(
      (await prisma.product.findUniqueOrThrow({ where: { id: drinkB.id } }))
        .stock,
    ).toBe(98);
    // v1 会话权益未被 v2 覆盖
    const v1Session = await prisma.spaceSession.findUniqueOrThrow({
      where: { id: Number(openedV1.id) },
    });
    expect(v1Session).toMatchObject({
      packageSpacePolicy: 'waived',
      packagePaidAmountFen: 3500,
      packageHourlyRateFen: null,
    });

    // 套餐商品下架（不再新售），已售 v1 券仍可读券并按原版履约
    await prisma.marketingProduct.update({
      where: { id: product.id },
      data: { isActive: false },
    });
    const spaceV1b = await createS11Space(
      prisma,
      env.storeId,
      env.spaceTypeId,
      {
        name: `${env.tag}-V1b空间`,
      },
    );
    const openedV1b = await readVoucherAndOpen(h, orderV1b, spaceV1b.id);
    expect(openedV1b.read.spacePackage?.packageName).toBe('旧版套餐');
    expect(openedV1b.opened.package?.packageName).toBe('旧版套餐');

    // 不具备履约条件不静默替换：新版券的实物商品B停用后，读券报缺口、开台拒绝
    await prisma.product.update({
      where: { id: drinkB.id },
      data: { isActive: false },
    });
    const orderV2Blocked = await createS11VoucherOrder(prisma, env, {
      productId: product.id,
      packageVersion: 2,
      paidAmountFen: 2500,
      quantity: 1,
      personCount: 3,
    });
    const blockedRead = await h.services.voucherRead.readVoucher(
      env.user,
      orderV2Blocked.voucherCode!,
      env.otherSpaceId,
    );
    expect(blockedRead.feasibility).toMatchObject({ feasible: false });
    expect(blockedRead.feasibility?.issues[0]).toMatchObject({
      kind: 'goods_inactive',
      productId: String(drinkB.id),
    });
    await expect(
      h.services.open.openSession(env.user, env.otherSpaceId, {
        billingMode: 'mixed',
        hourlyRate: 50,
        voucherOrderId: orderV2Blocked.id,
        openQuoteVersion: blockedRead.openQuoteVersion!,
        idempotencyKey: `s11-06-blocked-${orderV2Blocked.id}`,
      }),
    ).rejects.toThrow(/不存在或已停用/);
    expect(
      await prisma.spaceSession.count({
        where: { voucherOrderId: orderV2Blocked.id },
      }),
    ).toBe(0);
    expect(
      (
        await prisma.clubVoucherOrder.findUniqueOrThrow({
          where: { id: orderV2Blocked.id },
        })
      ).status,
    ).toBe('pending');
  });

  it('07 缺货与回滚：缺货整笔失败给出缺口、补货可重试；自核销态保留；扣库后绑定失败整笔回滚', async () => {
    // 场景 A：第二个商品不足 → 读券缺口 + 开台整笔失败 + 补货重试成功
    const envA = await createS11StoreEnv(prisma);
    const hA = createS11Harness(prisma, envA);
    const goodsA = await createS11Product(prisma, envA.storeId, {
      name: '商品A',
      priceFen: 1000,
      costFen: 400,
      stock: 10,
    });
    // 套餐保存阶段会校验商品可用库存：先以充足库存建套餐并发券，
    // 再在顾客到店读券前模拟其它消费把库存降到 3（真实缺货发生在已售券之后）
    const goodsB = await createS11Product(prisma, envA.storeId, {
      name: '商品B',
      priceFen: 800,
      costFen: 300,
      stock: 10,
    });
    const productA = await createS11SpacePackageProduct(prisma, envA, {
      name: '缺货套餐',
      priceYuan: 20,
      personCount: 2,
      spacePackage: buildSpacePackageInput({
        spacePolicy: 'waived',
        lines: [
          { kind: 'goods', productId: goodsA.id, quantity: 2 },
          { kind: 'goods', productId: goodsB.id, quantity: 5 },
        ],
      }),
    });
    const orderA = await createS11VoucherOrder(prisma, envA, {
      productId: productA.id,
      packageVersion: productA.packageVersion,
      paidAmountFen: 2000,
      quantity: 1,
      personCount: 2,
    });
    await prisma.product.update({
      where: { id: goodsB.id },
      data: { stock: 3 },
    });
    const readA = await hA.services.voucherRead.readVoucher(
      envA.user,
      orderA.voucherCode!,
      envA.spaceId,
    );
    expect(readA.feasibility).toMatchObject({ feasible: false });
    expect(readA.feasibility?.issues).toEqual([
      expect.objectContaining({
        kind: 'goods_stock_shortage',
        productId: String(goodsB.id),
        requiredQuantity: 5,
        availableStock: 3,
      }),
    ]);
    // 读券只读：库存不变、无流水
    expect(
      (await prisma.product.findUniqueOrThrow({ where: { id: goodsB.id } }))
        .stock,
    ).toBe(3);
    await expect(
      hA.services.open.openSession(envA.user, envA.spaceId, {
        billingMode: 'items',
        voucherOrderId: orderA.id,
        openQuoteVersion: readA.openQuoteVersion!,
        idempotencyKey: `s11-07-short-${orderA.id}`,
      }),
    ).rejects.toThrow(/库存不足：需要 5，当前可用 3/);
    // 事务整笔失败：无会话/履约行/流水/幂等/成功事件，券仍 pending
    expect(
      await prisma.spaceSession.count({ where: { storeId: envA.storeId } }),
    ).toBe(0);
    expect(
      await prisma.spaceSessionPackageItem.count({
        where: { session: { storeId: envA.storeId } },
      }),
    ).toBe(0);
    expect(
      await prisma.inventoryAdjustmentLog.count({
        where: { storeId: envA.storeId },
      }),
    ).toBe(0);
    expect(
      await prisma.spaceSessionOpenIdempotency.count({
        where: { storeId: envA.storeId },
      }),
    ).toBe(0);
    expect(hA.calls.voucherStatusChanged).toHaveLength(0);
    expect(
      await prisma.clubVoucherOrder.findUniqueOrThrow({
        where: { id: orderA.id },
      }),
    ).toMatchObject({ status: 'pending', usedSessionId: null, usedAt: null });
    expect(
      (await prisma.product.findUniqueOrThrow({ where: { id: goodsA.id } }))
        .stock,
    ).toBe(10);

    // 补货后同键重试成功（失败尝试未落幂等记录）
    await prisma.product.update({
      where: { id: goodsB.id },
      data: { stock: 10 },
    });
    const retried = await hA.services.open.openSession(
      envA.user,
      envA.spaceId,
      {
        billingMode: 'items',
        voucherOrderId: orderA.id,
        openQuoteVersion: readA.openQuoteVersion!,
        idempotencyKey: `s11-07-short-${orderA.id}`,
      },
    );
    expect(retried.packageKind).toBe('space_fixed');
    expect(
      (await prisma.product.findUniqueOrThrow({ where: { id: goodsA.id } }))
        .stock,
    ).toBe(8);
    expect(
      (await prisma.product.findUniqueOrThrow({ where: { id: goodsB.id } }))
        .stock,
    ).toBe(5);
    expect(hA.calls.voucherStatusChanged).toHaveLength(1);

    // 场景 B：顾客已自核销（used+verifyAt），库存冻结后不足失败 → 自核销状态原样保留；补货后开台保留 verifyAt
    const envB = await createS11StoreEnv(prisma);
    const hB = createS11Harness(prisma, envB);
    const bA = await createS11Product(prisma, envB.storeId, {
      name: '商品A',
      priceFen: 1000,
      costFen: 400,
      stock: 10,
    });
    const bB = await createS11Product(prisma, envB.storeId, {
      name: '商品B',
      priceFen: 800,
      costFen: 300,
      stock: 4,
    });
    const productB = await createS11SpacePackageProduct(prisma, envB, {
      name: '自核销套餐',
      priceYuan: 20,
      personCount: 2,
      spacePackage: buildSpacePackageInput({
        spacePolicy: 'waived',
        lines: [
          { kind: 'goods', productId: bA.id, quantity: 2 },
          { kind: 'goods', productId: bB.id, quantity: 3 },
        ],
      }),
    });
    const verifyAt = new Date('2026-12-20T08:00:00.000Z');
    const orderB = await createS11VoucherOrder(prisma, envB, {
      productId: productB.id,
      packageVersion: productB.packageVersion,
      paidAmountFen: 2000,
      quantity: 1,
      personCount: 2,
      status: 'used',
      verifyAt,
    });
    const readB = await hB.services.voucherRead.readVoucher(
      envB.user,
      orderB.voucherCode!,
      envB.spaceId,
    );
    // 冻结后库存不足
    await prisma.product.update({ where: { id: bB.id }, data: { stock: 1 } });
    await expect(
      hB.services.open.openSession(envB.user, envB.spaceId, {
        billingMode: 'items',
        voucherOrderId: orderB.id,
        openQuoteVersion: readB.openQuoteVersion!,
        idempotencyKey: `s11-07-selfverified-${orderB.id}`,
      }),
    ).rejects.toThrow(/库存不足/);
    const preserved = await prisma.clubVoucherOrder.findUniqueOrThrow({
      where: { id: orderB.id },
    });
    expect(preserved.status).toBe('used');
    expect(preserved.verifyAt?.getTime()).toBe(verifyAt.getTime());
    expect(preserved.usedAt).toBeNull();
    expect(preserved.usedSessionId).toBeNull();
    expect(
      await prisma.spaceSession.count({ where: { storeId: envB.storeId } }),
    ).toBe(0);
    expect(hB.calls.voucherStatusChanged).toHaveLength(0);

    await prisma.product.update({ where: { id: bB.id }, data: { stock: 10 } });
    const openedB = await hB.services.open.openSession(
      envB.user,
      envB.spaceId,
      {
        billingMode: 'items',
        voucherOrderId: orderB.id,
        openQuoteVersion: readB.openQuoteVersion!,
        idempotencyKey: `s11-07-selfverified-${orderB.id}`,
      },
    );
    const boundB = await prisma.clubVoucherOrder.findUniqueOrThrow({
      where: { id: orderB.id },
    });
    expect(boundB.status).toBe('used');
    expect(boundB.verifyAt?.getTime()).toBe(verifyAt.getTime());
    expect(boundB.usedAt).not.toBeNull();
    expect(boundB.usedSessionId).toBe(Number(openedB.id));

    // 场景 C：扣库后故意让最终绑定 UPDATE 影响 0 行 → 整笔回滚（库存/流水/会话/预约/幂等/事件），撤掉故障后可重试
    const envC = await createS11StoreEnv(prisma);
    const hC = createS11Harness(prisma, envC);
    const cA = await createS11Product(prisma, envC.storeId, {
      name: '商品A',
      priceFen: 1000,
      costFen: 400,
      stock: 10,
    });
    const productC = await createS11SpacePackageProduct(prisma, envC, {
      name: '回滚套餐',
      priceYuan: 15,
      personCount: 2,
      spacePackage: buildSpacePackageInput({
        spacePolicy: 'waived',
        lines: [{ kind: 'goods', productId: cA.id, quantity: 2 }],
      }),
    });
    const orderC = await createS11VoucherOrder(prisma, envC, {
      productId: productC.id,
      packageVersion: productC.packageVersion,
      paidAmountFen: 1500,
      quantity: 1,
      personCount: 2,
    });
    const reservation = await prisma.spaceReservation.create({
      data: {
        storeId: envC.storeId,
        spaceId: envC.spaceId,
        guestName: '预约客',
        reservedAt: new Date(),
        status: 'pending',
      },
    });
    const quoteC = await hC.services.voucherRead.readVoucher(
      envC.user,
      orderC.voucherCode!,
      envC.spaceId,
    );
    const fnName = `s11_skip_bind_${envC.storeId}`;
    await prisma.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION ${fnName}() RETURNS trigger AS $$
      BEGIN
        RETURN NULL;
      END;
      $$ LANGUAGE plpgsql
    `);
    await prisma.$executeRawUnsafe(`
      CREATE TRIGGER ${fnName}_trg
      BEFORE UPDATE ON club_voucher_orders
      FOR EACH ROW
      WHEN (NEW.used_session_id IS NOT NULL AND OLD.id = ${orderC.id})
      EXECUTE FUNCTION ${fnName}()
    `);
    try {
      await expect(
        hC.services.open.openSession(envC.user, envC.spaceId, {
          billingMode: 'items',
          voucherOrderId: orderC.id,
          openQuoteVersion: quoteC.openQuoteVersion!,
          idempotencyKey: `s11-07-rollback-${orderC.id}`,
          reservationId: reservation.id,
        }),
      ).rejects.toThrow(/已使用|无法使用/);
    } finally {
      await prisma.$executeRawUnsafe(
        `DROP TRIGGER IF EXISTS ${fnName}_trg ON club_voucher_orders`,
      );
      await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${fnName}()`);
    }
    // 整笔回滚自证
    expect(
      (await prisma.product.findUniqueOrThrow({ where: { id: cA.id } })).stock,
    ).toBe(10);
    expect(
      await prisma.inventoryAdjustmentLog.count({
        where: { storeId: envC.storeId },
      }),
    ).toBe(0);
    expect(
      await prisma.spaceSession.count({ where: { storeId: envC.storeId } }),
    ).toBe(0);
    expect(
      await prisma.spaceSessionPackageItem.count({
        where: { session: { storeId: envC.storeId } },
      }),
    ).toBe(0);
    expect(
      await prisma.spaceSessionOpenIdempotency.count({
        where: { storeId: envC.storeId },
      }),
    ).toBe(0);
    expect(
      await prisma.commissionRecord.count({ where: { storeId: envC.storeId } }),
    ).toBe(0);
    expect(
      (
        await prisma.spaceReservation.findUniqueOrThrow({
          where: { id: reservation.id },
        })
      ).status,
    ).toBe('pending');
    expect(
      await prisma.clubVoucherOrder.findUniqueOrThrow({
        where: { id: orderC.id },
      }),
    ).toMatchObject({
      status: 'pending',
      usedSessionId: null,
      usedAt: null,
      usedStoreId: null,
    });
    expect(hC.calls.voucherStatusChanged).toHaveLength(0);
    // 撤掉故障后同键重试：正常核销、预约履约、库存只扣一次
    const openedC = await hC.services.open.openSession(
      envC.user,
      envC.spaceId,
      {
        billingMode: 'items',
        voucherOrderId: orderC.id,
        openQuoteVersion: quoteC.openQuoteVersion!,
        idempotencyKey: `s11-07-rollback-${orderC.id}`,
        reservationId: reservation.id,
      },
    );
    expect(
      (await prisma.product.findUniqueOrThrow({ where: { id: cA.id } })).stock,
    ).toBe(8);
    expect(
      (
        await prisma.spaceReservation.findUniqueOrThrow({
          where: { id: reservation.id },
        })
      ).status,
    ).toBe('fulfilled');
    expect(Number(openedC.id)).toBeGreaterThan(0);
    expect(hC.calls.voucherStatusChanged).toHaveLength(1);
    // 结账仍可正常完成（回滚未留下半截会话数据）
    const settledC = await previewAndCheckoutSession(hC, Number(openedC.id));
    expect(settledC.preview.preview.totalAmount).toBe(0);
  });
});
