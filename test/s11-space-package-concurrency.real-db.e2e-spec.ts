/**
 * S11 验收用例真实库自动化（五）：用例 08 并发与重试（隔离 PostgreSQL、独立连接与同步屏障）
 *
 * 验证数据库行锁/唯一约束/statement_timestamp 条件更新在真实并发下的表现：
 * 双击/同键重发、同键异参、两台抢一券、同台两券、锁等待后过期、开台并发退款占位、并发结账双击。
 */
import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../src/prisma/prisma.service';
import {
  createS11Harness,
  createS11Prisma,
  delayMs,
  readVoucherAndOpen,
  type S11Harness,
} from './s11-space-package.harness';
import {
  buildSpacePackageInput,
  createS11Product,
  createS11Space,
  createS11SpacePackageProduct,
  createS11StoreEnv,
  createS11VoucherOrder,
  type S11StoreEnv,
} from './s11-space-package.fixtures';
import { buildSpacePackageOpenQuoteVersion } from '../src/purely-profit/operations/spaces/space-session-package.shared';

jest.setTimeout(120_000);

interface PackageFixture {
  env: S11StoreEnv;
  h: S11Harness;
  product: { id: number; packageVersion: number };
  goods: { id: number };
  paidFen: number;
}

const setupPackage = async (
  prisma: PrismaService,
  options: {
    expiresAt?: Date | null;
    priceYuan?: number;
    paidFen?: number;
  } = {},
): Promise<PackageFixture> => {
  const env = await createS11StoreEnv(prisma);
  const h = createS11Harness(prisma, env);
  const goods = await createS11Product(prisma, env.storeId, {
    name: '套餐商品',
    priceFen: 1000,
    costFen: 400,
    stock: 100,
  });
  const product = await createS11SpacePackageProduct(prisma, env, {
    name: '并发套餐',
    priceYuan: options.priceYuan ?? 15,
    personCount: 2,
    spacePackage: buildSpacePackageInput({
      spacePolicy: 'waived',
      lines: [{ kind: 'goods', productId: goods.id, quantity: 2 }],
    }),
  });
  return { env, h, product, goods, paidFen: options.paidFen ?? 1500 };
};

const openVoucherOrder = async (
  prisma: PrismaService,
  fixture: PackageFixture,
  options: { expiresAt?: Date | null } = {},
) =>
  createS11VoucherOrder(prisma, fixture.env, {
    productId: fixture.product.id,
    packageVersion: fixture.product.packageVersion,
    paidAmountFen: fixture.paidFen,
    quantity: 1,
    personCount: 2,
    ...(options.expiresAt !== undefined
      ? { expiresAt: options.expiresAt }
      : {}),
  });

/** 用一个外部事务持有目标行锁，等 markLocked 后由调用方 release */
const holdRowLock = (
  prisma: PrismaService,
  lockSql: (tx: Prisma.TransactionClient) => Promise<unknown>,
) => {
  const gate: {
    markLocked: (() => void) | null;
    release: (() => void) | null;
  } = { markLocked: null, release: null };
  const locked = new Promise<void>((resolve) => {
    gate.markLocked = resolve;
  });
  const allowRelease = new Promise<void>((resolve) => {
    gate.release = resolve;
  });
  const txPromise = prisma.$transaction(
    async (tx) => {
      await lockSql(tx);
      gate.markLocked?.();
      await allowRelease;
    },
    { timeout: 20_000 },
  );
  return {
    locked,
    release: () => gate.release?.(),
    txPromise,
  };
};

describe('S11 空间套餐真实库验收：并发与重试（08）', () => {
  let prisma: PrismaService;

  beforeAll(async () => {
    prisma = createS11Prisma();
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('08 双击/同键断网重发：同键同参并发只核销一次、另一请求回放原结果', async () => {
    const fixture = await setupPackage(prisma);
    const { env, h } = fixture;
    const order = await openVoucherOrder(prisma, fixture);
    const quote = buildSpacePackageOpenQuoteVersion({
      storeId: env.storeId,
      voucherOrderId: order.id,
      packageVersionId: order.packageVersionId,
      packageVersion: order.packageVersion,
      spaceId: env.spaceId,
    });
    const payload = {
      billingMode: 'items' as const,
      voucherOrderId: order.id,
      openQuoteVersion: quote,
      idempotencyKey: `s11-08-double-${order.id}`,
      guestCount: 2,
    };
    // 外部事务先锁空间行：两个请求都会进入事务并阻塞在空间行锁上
    const spaceLock = holdRowLock(prisma, async (tx) => {
      await tx.$queryRaw`SELECT id FROM spaces WHERE id = ${env.spaceId} FOR UPDATE`;
    });
    await spaceLock.locked;
    const p1 = h.services.open.openSession(env.user, env.spaceId, payload);
    const p2 = h.services.open.openSession(env.user, env.spaceId, payload);
    await delayMs(120);
    spaceLock.release();
    await spaceLock.txPromise;

    const results = await Promise.all([p1, p2]);
    expect(results[0].id).toBe(results[1].id);
    const sessionId = Number(results[0].id);
    expect(
      await prisma.spaceSession.count({ where: { storeId: env.storeId } }),
    ).toBe(1);
    expect(
      await prisma.spaceSessionOpenIdempotency.count({
        where: { storeId: env.storeId },
      }),
    ).toBe(1);
    expect(h.calls.voucherStatusChanged).toHaveLength(1);
    expect(
      (
        await prisma.product.findUniqueOrThrow({
          where: { id: fixture.goods.id },
        })
      ).stock,
    ).toBe(98);
    expect(
      await prisma.inventoryAdjustmentLog.count({
        where: { storeId: env.storeId },
      }),
    ).toBe(1);
    expect(
      (
        await prisma.clubVoucherOrder.findUniqueOrThrow({
          where: { id: order.id },
        })
      ).usedSessionId,
    ).toBe(sessionId);

    // 同键同参在空间已占用后重发：直接回放原结果，不再执行事务/广播
    const replay = await h.services.open.openSession(
      env.user,
      env.spaceId,
      payload,
    );
    expect(replay.id).toBe(results[0].id);
    expect(h.calls.voucherStatusChanged).toHaveLength(1);
    expect(
      await prisma.spaceSession.count({ where: { storeId: env.storeId } }),
    ).toBe(1);

    // 同键异参：拒绝
    await expect(
      h.services.open.openSession(env.user, env.spaceId, {
        ...payload,
        guestCount: 3,
      }),
    ).rejects.toThrow(/幂等键的请求参数不一致/);
    // 同键跨空间（参数哈希含空间）也拒绝
    const space2 = await createS11Space(prisma, env.storeId, env.spaceTypeId, {
      name: `${env.tag}-跨空间同键`,
    });
    await expect(
      h.services.open.openSession(env.user, space2.id, payload),
    ).rejects.toThrow(/幂等键的请求参数不一致/);
    expect(
      await prisma.spaceSession.count({ where: { spaceId: space2.id } }),
    ).toBe(0);
  });

  it('08 两台抢一券：仅一台成功，无重复扣库/绑定/广播', async () => {
    const fixture = await setupPackage(prisma);
    const { env, h } = fixture;
    const order = await openVoucherOrder(prisma, fixture);
    const space2 = await createS11Space(prisma, env.storeId, env.spaceTypeId, {
      name: `${env.tag}-抢券空间2`,
    });
    const quoteFor = (spaceId: number) =>
      buildSpacePackageOpenQuoteVersion({
        storeId: env.storeId,
        voucherOrderId: order.id,
        packageVersionId: order.packageVersionId,
        packageVersion: order.packageVersion,
        spaceId,
      });
    // 外部事务锁券行：两张台子各自锁住自己的空间后都阻塞在券行锁
    const voucherLock = holdRowLock(prisma, async (tx) => {
      await tx.$queryRaw`SELECT id FROM club_voucher_orders WHERE id = ${order.id} FOR UPDATE`;
    });
    await voucherLock.locked;
    const attempt = (spaceId: number, key: string) =>
      h.services.open.openSession(env.user, spaceId, {
        billingMode: 'items',
        voucherOrderId: order.id,
        openQuoteVersion: quoteFor(spaceId),
        idempotencyKey: key,
        guestCount: 2,
      });
    const p1 = attempt(env.spaceId, `s11-08-grab-1-${order.id}`);
    const p2 = attempt(space2.id, `s11-08-grab-2-${order.id}`);
    await delayMs(120);
    voucherLock.release();
    await voucherLock.txPromise;

    const settled = await Promise.allSettled([p1, p2]);
    const fulfilled = settled.filter((r) => r.status === 'fulfilled');
    const rejected = settled.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(String((rejected[0] as PromiseRejectedResult).reason)).toContain(
      '已使用',
    );
    const winner = fulfilled[0] as PromiseFulfilledResult<{ id: string }>;
    const winnerSessionId = Number(winner.value.id);
    expect(
      await prisma.spaceSession.count({
        where: { storeId: env.storeId, voucherOrderId: order.id },
      }),
    ).toBe(1);
    expect(
      await prisma.spaceSession.count({ where: { storeId: env.storeId } }),
    ).toBe(1);
    const bound = await prisma.clubVoucherOrder.findUniqueOrThrow({
      where: { id: order.id },
    });
    expect(bound.usedSessionId).toBe(winnerSessionId);
    expect(
      (
        await prisma.product.findUniqueOrThrow({
          where: { id: fixture.goods.id },
        })
      ).stock,
    ).toBe(98);
    expect(
      await prisma.inventoryAdjustmentLog.count({
        where: { storeId: env.storeId },
      }),
    ).toBe(1);
    expect(h.calls.voucherStatusChanged).toHaveLength(1);
  });

  it('08 同台两券：仅一张券成功，另一张保持 pending', async () => {
    const fixture = await setupPackage(prisma);
    const { env, h } = fixture;
    const orderA = await openVoucherOrder(prisma, fixture);
    const orderB = await openVoucherOrder(prisma, fixture);
    const buildPayload = (order: typeof orderA, key: string) => ({
      billingMode: 'items' as const,
      voucherOrderId: order.id,
      openQuoteVersion: buildSpacePackageOpenQuoteVersion({
        storeId: env.storeId,
        voucherOrderId: order.id,
        packageVersionId: order.packageVersionId,
        packageVersion: order.packageVersion,
        spaceId: env.spaceId,
      }),
      idempotencyKey: key,
      guestCount: 2,
    });
    const spaceLock = holdRowLock(prisma, async (tx) => {
      await tx.$queryRaw`SELECT id FROM spaces WHERE id = ${env.spaceId} FOR UPDATE`;
    });
    await spaceLock.locked;
    const pA = h.services.open.openSession(
      env.user,
      env.spaceId,
      buildPayload(orderA, `s11-08-two-a-${orderA.id}`),
    );
    const pB = h.services.open.openSession(
      env.user,
      env.spaceId,
      buildPayload(orderB, `s11-08-two-b-${orderB.id}`),
    );
    await delayMs(120);
    spaceLock.release();
    await spaceLock.txPromise;

    const settled = await Promise.allSettled([pA, pB]);
    const fulfilled = settled.filter((r) => r.status === 'fulfilled');
    const rejected = settled.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(String((rejected[0] as PromiseRejectedResult).reason)).toContain(
      '空间当前使用中',
    );
    const orders = await prisma.clubVoucherOrder.findMany({
      where: { id: { in: [orderA.id, orderB.id] } },
    });
    expect(orders.filter((row) => row.status === 'used')).toHaveLength(1);
    expect(orders.filter((row) => row.status === 'pending')).toHaveLength(1);
    expect(orders.filter((row) => row.usedSessionId !== null)).toHaveLength(1);
    expect(
      await prisma.spaceSession.count({ where: { spaceId: env.spaceId } }),
    ).toBe(1);
    expect(
      (
        await prisma.product.findUniqueOrThrow({
          where: { id: fixture.goods.id },
        })
      ).stock,
    ).toBe(98);
    expect(h.calls.voucherStatusChanged).toHaveLength(1);
  });

  it('08 锁等待后过期：等待券行锁期间跨过有效期，恢复后绝不绑定', async () => {
    const fixture = await setupPackage(prisma);
    const { env, h } = fixture;
    const expiresAt = new Date(Date.now() + 1500);
    const order = await openVoucherOrder(prisma, fixture, { expiresAt });
    const read = await h.services.voucherRead.readVoucher(
      env.user,
      order.voucherCode!,
      env.spaceId,
    );
    const voucherLock = holdRowLock(prisma, async (tx) => {
      await tx.$queryRaw`SELECT id FROM club_voucher_orders WHERE id = ${order.id} FOR UPDATE`;
    });
    await voucherLock.locked;
    const promise = h.services.open.openSession(env.user, env.spaceId, {
      billingMode: 'items',
      voucherOrderId: order.id,
      openQuoteVersion: read.openQuoteVersion!,
      idempotencyKey: `s11-08-expire-${order.id}`,
      guestCount: 2,
    });
    ensureRejectionHandled(promise);
    // 等待超过有效期后再放锁
    await delayMs(2000);
    voucherLock.release();
    await voucherLock.txPromise;
    await expect(promise).rejects.toThrow(/已过期/);
    expect(
      await prisma.spaceSession.count({ where: { storeId: env.storeId } }),
    ).toBe(0);
    expect(
      await prisma.inventoryAdjustmentLog.count({
        where: { storeId: env.storeId },
      }),
    ).toBe(0);
    expect(
      await prisma.spaceSessionOpenIdempotency.count({
        where: { storeId: env.storeId },
      }),
    ).toBe(0);
    expect(h.calls.voucherStatusChanged).toHaveLength(0);
    const row = await prisma.clubVoucherOrder.findUniqueOrThrow({
      where: { id: order.id },
    });
    expect(row).toMatchObject({
      status: 'pending',
      usedSessionId: null,
      usedAt: null,
    });
  });

  it('08 开台并发退款占位：锁等待期间写入 refund_no 后开台拒绝，不落任何写入', async () => {
    const fixture = await setupPackage(prisma);
    const { env, h } = fixture;
    const order = await openVoucherOrder(prisma, fixture);
    const read = await h.services.voucherRead.readVoucher(
      env.user,
      order.voucherCode!,
      env.spaceId,
    );
    const voucherLock = holdRowLock(prisma, async (tx) => {
      await tx.$queryRaw`SELECT id FROM club_voucher_orders WHERE id = ${order.id} FOR UPDATE`;
      // 持锁期间写入退款占位（模拟退款请求先拿到券行）
      await tx.clubVoucherOrder.update({
        where: { id: order.id },
        data: { refundNo: `S11REF-${order.id}` },
      });
    });
    await voucherLock.locked;
    const promise = h.services.open.openSession(env.user, env.spaceId, {
      billingMode: 'items',
      voucherOrderId: order.id,
      openQuoteVersion: read.openQuoteVersion!,
      idempotencyKey: `s11-08-refunding-${order.id}`,
      guestCount: 2,
    });
    ensureRejectionHandled(promise);
    await delayMs(120);
    voucherLock.release();
    await voucherLock.txPromise;
    await expect(promise).rejects.toThrow(/退款处理中/);
    expect(
      await prisma.spaceSession.count({ where: { storeId: env.storeId } }),
    ).toBe(0);
    expect(
      await prisma.inventoryAdjustmentLog.count({
        where: { storeId: env.storeId },
      }),
    ).toBe(0);
    expect(
      (
        await prisma.product.findUniqueOrThrow({
          where: { id: fixture.goods.id },
        })
      ).stock,
    ).toBe(100);
    expect(h.calls.voucherStatusChanged).toHaveLength(0);
    const row = await prisma.clubVoucherOrder.findUniqueOrThrow({
      where: { id: order.id },
    });
    expect(row).toMatchObject({
      status: 'pending',
      refundNo: `S11REF-${order.id}`,
      usedSessionId: null,
      usedAt: null,
    });
  });

  it('08 并发结账双击：唯一销售单、唯一现金流、库存流水只回填一次', async () => {
    const fixture = await setupPackage(prisma, {
      priceYuan: 10,
      paidFen: 1000,
    });
    const { env, h } = fixture;
    const order = await openVoucherOrder(prisma, fixture);
    const { sessionId } = await readVoucherAndOpen(h, order, env.spaceId);
    const preview = await h.services.checkout.previewSpaceSessionCheckout(
      env.user,
      sessionId,
      {},
    );
    const checkoutDto = {
      paymentMethod: 'cash' as const,
      lockId: preview.lockId,
      lockedAt: preview.lockedAt,
      expectedPayable: preview.preview.totalAmount,
    };
    const settled = await Promise.allSettled([
      h.services.checkout.checkoutSpaceSession(
        env.user,
        sessionId,
        checkoutDto,
      ),
      h.services.checkout.checkoutSpaceSession(
        env.user,
        sessionId,
        checkoutDto,
      ),
    ]);
    const fulfilled = settled.filter((r) => r.status === 'fulfilled');
    const rejected = settled.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect([
      await prisma.saleOrder.count({ where: { storeId: env.storeId } }),
    ]).toEqual([1]);
    const saleOrder = await prisma.saleOrder.findFirstOrThrow({
      where: { storeId: env.storeId },
    });
    expect(saleOrder).toMatchObject({ totalRevenue: 1000, totalProfit: 200 });
    expect(
      await prisma.financeCashFlowRecord.count({
        where: { storeId: env.storeId },
      }),
    ).toBe(1);
    const logs = await prisma.inventoryAdjustmentLog.findMany({
      where: { storeId: env.storeId },
    });
    expect(logs).toHaveLength(1);
    expect(logs[0].saleOrderId).toBe(saleOrder.id);
    expect(
      (
        await prisma.spaceSession.findUniqueOrThrow({
          where: { id: sessionId },
        })
      ).saleOrderId,
    ).toBe(saleOrder.id);
    expect(
      (
        await prisma.product.findUniqueOrThrow({
          where: { id: fixture.goods.id },
        })
      ).stock,
    ).toBe(98);
    expect(await prisma.commissionRecord.count({ where: { sessionId } })).toBe(
      0,
    );
  });
});

/** 防止未及时 attach 的 rejection 触发未处理拒绝告警（Promise 仍由 expect 消费） */
const ensureRejectionHandled = (promise: Promise<unknown>): void => {
  const swallow = async (): Promise<void> => {
    try {
      await promise;
    } catch {
      // 原始 rejection 由后续 expect(...).rejects 断言消费
    }
  };
  void swallow();
};
