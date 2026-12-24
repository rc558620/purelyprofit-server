/**
 * S11 验收用例真实库自动化（三）：用例 09 支付与售后真实库部分
 *
 * 覆盖可本地闭环的链路：顾客自核销 → 商家开台（保留 verifyAt）→ 已绑定不可退；
 * 余额渠道退款一次回补（余额/积分/券份数）；0 元订单不调用微信退款；
 * 退款占位（退款中）不可读券/不可开台。真实微信支付/回调/退款出款留待环境实测。
 */
import type { PrismaService } from '../src/prisma/prisma.service';
import {
  createS11Harness,
  createS11Prisma,
  readVoucherAndOpen,
} from './s11-space-package.harness';
import {
  buildSpacePackageInput,
  createS11Product,
  createS11SpacePackageProduct,
  createS11StoreEnv,
  createS11VoucherOrder,
  type S11StoreEnv,
} from './s11-space-package.fixtures';
import { ClubVoucherOrderVerifyService } from '../src/purely-club/voucher-orders/club-voucher-order-verify.service';
import { ClubVoucherOrderQueryService } from '../src/purely-club/voucher-orders/club-voucher-order-query.service';
import { ClubVoucherOrderRefundService } from '../src/purely-club/voucher-orders/club-voucher-order-refund.service';
import { buildSpacePackageOpenQuoteVersion } from '../src/purely-profit/operations/spaces/space-session-package.shared';
import type { ClubCurrentContext } from '../src/purely-club/stores/club-stores.types';
import type { AuthenticatedUser } from '../src/purely-profit/auth/strategies/jwt.strategy';
import type { ScanOrderingRealtimeService } from '../src/purely-club/scan-ordering/scan-ordering-realtime.service';

jest.setTimeout(120_000);

const makeClubContext = (env: S11StoreEnv): ClubCurrentContext =>
  ({
    user: {
      id: env.clubUserId,
      email: `${env.tag}-club@example.com`,
      name: '顾客',
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    } as unknown as AuthenticatedUser,
    store: {
      id: env.storeId,
      name: `${env.tag}-门店`,
      address: null,
      businessMode: 'general',
      memberCareEnabled: false,
      technicianLabel: '技师',
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    },
  }) as unknown as ClubCurrentContext;

const createRealtimeRecorder = () => {
  const events: Array<Record<string, unknown>> = [];
  const realtime = {
    publishVoucherOrderStatusChanged: (payload: Record<string, unknown>) => {
      events.push(payload);
    },
    publishSpaceSessionSettled: () => undefined,
  } as unknown as ScanOrderingRealtimeService;
  return { realtime, events };
};

describe('S11 空间套餐真实库验收：支付与售后（09）', () => {
  let prisma: PrismaService;

  beforeAll(async () => {
    prisma = createS11Prisma();
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('09 余额与 0 元退款：退款终态一次落库、余额/积分/券份数各回补一次、0 元不调微信', async () => {
    const env = await createS11StoreEnv(prisma);
    const productRow = await createS11SpacePackageProduct(prisma, env, {
      name: '退款套餐',
      priceYuan: 20,
      stock: 9, // 模拟已售出 1 份：购买时原子预占后的券库存
      personCount: 2,
      spacePackage: buildSpacePackageInput({
        spacePolicy: 'waived',
        lines: [
          {
            kind: 'goods',
            productId: (
              await createS11Product(prisma, env.storeId, {
                name: '退款商品',
                priceFen: 2000,
                costFen: 800,
                stock: 100,
              })
            ).id,
            quantity: 2,
          },
        ],
      }),
    });
    const customer = await prisma.marketingCustomer.create({
      data: {
        storeId: env.storeId,
        name: '张三',
        phone: '13800138000',
        balance: 500,
        points: 500,
        totalSpent: 2000,
        visitCount: 1,
      },
    });
    const order = await createS11VoucherOrder(prisma, env, {
      productId: productRow.id,
      packageVersion: productRow.packageVersion,
      paidAmountFen: 2000,
      quantity: 1,
      personCount: 2,
      paymentChannel: 'balance',
    });
    await prisma.clubVoucherOrder.update({
      where: { id: order.id },
      data: { customerId: customer.id, pointsUsed: 100, pointsAwarded: 50 },
    });
    const { realtime, events } = createRealtimeRecorder();
    let wechatRefundCalls = 0;
    const wechatRefundStub = {
      refundVoucher: () => {
        wechatRefundCalls += 1;
        return Promise.resolve({ status: 'SUCCESS' });
      },
      queryRefund: () => {
        wechatRefundCalls += 1;
        return Promise.resolve({ status: 'SUCCESS' });
      },
    };
    const refundService = new ClubVoucherOrderRefundService(
      prisma,
      wechatRefundStub as never,
      realtime,
    );
    const ctx = makeClubContext(env);

    const first = await refundService.refundVoucherOrder(ctx, order.orderNo);
    expect(first).toMatchObject({
      orderNo: order.orderNo,
      status: 'refunded',
      refundAmountFen: 2000,
    });
    expect(wechatRefundCalls).toBe(0);
    const refunded = await prisma.clubVoucherOrder.findUniqueOrThrow({
      where: { id: order.id },
    });
    expect(refunded).toMatchObject({
      status: 'refunded',
      refundAmountFen: 2000,
      refundChannel: 'balance',
    });
    expect(refunded.refundNo).not.toBeNull();
    expect(refunded.refundAt).not.toBeNull();
    // 余额/积分/券份数各回补一次：500+2000；500+100-50；9+1=10
    expect(
      (
        await prisma.marketingCustomer.findUniqueOrThrow({
          where: { id: customer.id },
        })
      ).balance,
    ).toBe(2500);
    expect(
      (
        await prisma.marketingCustomer.findUniqueOrThrow({
          where: { id: customer.id },
        })
      ).points,
    ).toBe(550);
    expect(
      (
        await prisma.marketingProduct.findUniqueOrThrow({
          where: { id: productRow.id },
        })
      ).stock,
    ).toBe(10);
    const pointRecords = await prisma.marketingPointsRecord.findMany({
      where: { storeId: env.storeId, customerId: customer.id },
      orderBy: { id: 'asc' },
    });
    expect(pointRecords.map((row) => [row.type, row.amount])).toEqual([
      ['earn', 100],
      ['spend', -50],
    ]);
    expect(events.filter((event) => event.status === 'refunded')).toHaveLength(
      1,
    );
    // 已退款幂等：重复调用不重复回补
    await refundService.refundVoucherOrder(ctx, order.orderNo);
    expect(
      (
        await prisma.marketingCustomer.findUniqueOrThrow({
          where: { id: customer.id },
        })
      ).balance,
    ).toBe(2500);
    expect(
      (
        await prisma.marketingProduct.findUniqueOrThrow({
          where: { id: productRow.id },
        })
      ).stock,
    ).toBe(10);
    expect(wechatRefundCalls).toBe(0);

    // 0 元订单：不走微信出款，直接本地终态并回补券份数
    const envZero = await createS11StoreEnv(prisma);
    const zeroProduct = await createS11SpacePackageProduct(prisma, envZero, {
      name: '零元套餐',
      priceYuan: 10,
      stock: 9,
      personCount: 1,
      spacePackage: buildSpacePackageInput({
        spacePolicy: 'no_fee',
        lines: [
          {
            kind: 'service',
            name: '体验服务',
            unit: '次',
            quantity: 1,
            referencePrice: 10,
          },
        ],
      }),
    });
    const zeroOrder = await createS11VoucherOrder(prisma, envZero, {
      productId: zeroProduct.id,
      packageVersion: zeroProduct.packageVersion,
      paidAmountFen: 0,
      quantity: 1,
      personCount: 1,
      paymentChannel: 'wechat',
    });
    const zeroRecorder = createRealtimeRecorder();
    let zeroWechatCalls = 0;
    const zeroRefundService = new ClubVoucherOrderRefundService(
      prisma,
      {
        refundVoucher: () => {
          zeroWechatCalls += 1;
          return Promise.resolve({ status: 'SUCCESS' });
        },
        queryRefund: () => {
          zeroWechatCalls += 1;
          return Promise.resolve({ status: 'SUCCESS' });
        },
      } as never,
      zeroRecorder.realtime,
    );
    const zeroResult = await zeroRefundService.refundVoucherOrder(
      makeClubContext(envZero),
      zeroOrder.orderNo,
    );
    expect(zeroResult).toMatchObject({
      orderNo: zeroOrder.orderNo,
      status: 'refunded',
      refundAmountFen: 0,
    });
    expect(zeroWechatCalls).toBe(0);
    const zeroRow = await prisma.clubVoucherOrder.findUniqueOrThrow({
      where: { id: zeroOrder.id },
    });
    expect(zeroRow.refundChannel).toBe('wechat');
    expect(
      (
        await prisma.marketingProduct.findUniqueOrThrow({
          where: { id: zeroProduct.id },
        })
      ).stock,
    ).toBe(10);
  });

  it('09 自核销后商家开台保留 verifyAt，绑定后不可核销/不可退款；退款中占位不可读券/不可开台', async () => {
    const env = await createS11StoreEnv(prisma);
    const h = createS11Harness(prisma, env);
    const goods = await createS11Product(prisma, env.storeId, {
      name: '礼盒',
      priceFen: 2000,
      costFen: 900,
      stock: 50,
    });
    const product = await createS11SpacePackageProduct(prisma, env, {
      name: '自核销套餐',
      priceYuan: 20,
      personCount: 2,
      spacePackage: buildSpacePackageInput({
        spacePolicy: 'no_fee',
        lines: [{ kind: 'goods', productId: goods.id, quantity: 2 }],
      }),
    });
    const order = await createS11VoucherOrder(prisma, env, {
      productId: product.id,
      packageVersion: product.packageVersion,
      paidAmountFen: 2000,
      quantity: 1,
      personCount: 2,
    });
    const { realtime, events } = createRealtimeRecorder();
    const verifyService = new ClubVoucherOrderVerifyService(prisma, realtime);
    const queryService = new ClubVoucherOrderQueryService(prisma);
    const ctx = makeClubContext(env);

    // 顾客端立即核销：used + verifyAt，未绑定会话
    const verified = await verifyService.verifyVoucherOrder(ctx, order.orderNo);
    expect(verified.status).toBe('used');
    expect(verified.verifyAt).toBeTruthy();
    const afterVerify = await prisma.clubVoucherOrder.findUniqueOrThrow({
      where: { id: order.id },
    });
    expect(afterVerify.status).toBe('used');
    expect(afterVerify.verifyAt).not.toBeNull();
    expect(afterVerify.usedAt).toBeNull();
    expect(afterVerify.usedSessionId).toBeNull();
    expect(events.filter((event) => event.status === 'used')).toHaveLength(1);
    // 重复自核销幂等（返回上海墙钟到分钟，与首次返回一致）
    const verifiedAgain = await verifyService.verifyVoucherOrder(
      ctx,
      order.orderNo,
    );
    expect(verifiedAgain.verifyAt).toBe(verified.verifyAt);
    expect(events.filter((event) => event.status === 'used')).toHaveLength(1);

    // C 端详情：已核销待商家录单
    const detailBefore = await queryService.getVoucherOrderDetail(
      ctx,
      order.orderNo,
    );
    expect(detailBefore).toMatchObject({
      status: 'used',
      statusLabel: '已核销 · 待商家录单',
      packageKind: 'space_fixed',
      verifyAt: expect.any(String),
    });
    expect(detailBefore.usedSessionId).toBeUndefined();
    expect(detailBefore.spacePackage?.spacePolicy).toBe('no_fee');
    expect(detailBefore.spacePackage?.lines).toEqual([
      expect.objectContaining({
        kind: 'goods',
        productName: '礼盒',
        totalQuantity: 2,
        purchaseQuantity: 1,
      }),
    ]);
    expect(JSON.stringify(detailBefore)).not.toContain('cost');

    // 商家读取自核销券并开台：保留 verifyAt，写入 usedAt/usedSessionId
    const verifyAtMs = afterVerify.verifyAt!.getTime();
    const opened = await readVoucherAndOpen(h, order, env.spaceId);
    const bound = await prisma.clubVoucherOrder.findUniqueOrThrow({
      where: { id: order.id },
    });
    expect(bound.status).toBe('used');
    expect(bound.verifyAt!.getTime()).toBe(verifyAtMs);
    expect(bound.usedAt).not.toBeNull();
    expect(bound.usedSessionId).toBe(opened.sessionId);
    expect(bound.usedStoreId).toBe(env.storeId);
    expect(
      h.calls.voucherStatusChanged.filter((event) => event.status === 'used'),
    ).toHaveLength(1);
    // 开台各扣 2 件
    expect(
      (await prisma.product.findUniqueOrThrow({ where: { id: goods.id } }))
        .stock,
    ).toBe(48);

    // C 端详情：已开台使用，带 usedSessionId
    const detailAfter = await queryService.getVoucherOrderDetail(
      ctx,
      order.orderNo,
    );
    expect(detailAfter).toMatchObject({
      status: 'used',
      statusLabel: '已开台使用',
      usedSessionId: opened.sessionId,
    });
    expect(detailAfter.usedAt).toBeTruthy();

    // 已绑定后：顾客再次自核销被拒；用户/商家退款均被拒；状态未被改动
    await expect(
      verifyService.verifyVoucherOrder(ctx, order.orderNo),
    ).rejects.toThrow(/已到店履约使用/);
    const refundService = new ClubVoucherOrderRefundService(
      prisma,
      {} as never,
      realtime,
    );
    await expect(
      refundService.refundVoucherOrder(ctx, order.orderNo),
    ).rejects.toThrow(/已开台使用，无法退款/);
    await expect(
      refundService.rejectVoucherOrderByMerchant({
        storeId: env.storeId,
        orderNo: order.orderNo,
        rejectedByStaffName: '老板',
        rejectedByStaffRole: 'owner',
      }),
    ).rejects.toThrow(/已开台使用，无法退款/);
    const afterRejectedRefund = await prisma.clubVoucherOrder.findUniqueOrThrow(
      {
        where: { id: order.id },
      },
    );
    expect(afterRejectedRefund).toMatchObject({
      status: 'used',
      refundNo: null,
      refundAt: null,
      usedSessionId: opened.sessionId,
    });

    // 退款中占位：不可读券、不可开台（另一张券 + 另一个空间）
    const env2 = await createS11StoreEnv(prisma);
    const h2 = createS11Harness(prisma, env2);
    const goods2 = await createS11Product(prisma, env2.storeId, {
      name: '占位商品',
      priceFen: 1000,
      costFen: 400,
      stock: 10,
    });
    const product2 = await createS11SpacePackageProduct(prisma, env2, {
      name: '占位套餐',
      priceYuan: 10,
      personCount: 2,
      spacePackage: buildSpacePackageInput({
        spacePolicy: 'no_fee',
        lines: [{ kind: 'goods', productId: goods2.id, quantity: 1 }],
      }),
    });
    const order2 = await createS11VoucherOrder(prisma, env2, {
      productId: product2.id,
      packageVersion: product2.packageVersion,
      paidAmountFen: 1000,
      quantity: 1,
      personCount: 2,
    });
    await prisma.clubVoucherOrder.update({
      where: { id: order2.id },
      data: { refundNo: `S11REFUNDING${order2.id}`, status: 'pending' },
    });
    await expect(
      h2.services.voucherRead.readVoucher(
        env2.user,
        order2.voucherCode!,
        env2.spaceId,
      ),
    ).rejects.toThrow(/退款处理中/);
    const quote2 = buildSpacePackageOpenQuoteVersion({
      storeId: env2.storeId,
      voucherOrderId: order2.id,
      packageVersionId: order2.packageVersionId,
      packageVersion: order2.packageVersion,
      spaceId: env2.spaceId,
    });
    await expect(
      h2.services.open.openSession(env2.user, env2.spaceId, {
        billingMode: 'items',
        voucherOrderId: order2.id,
        openQuoteVersion: quote2,
        idempotencyKey: `s11-09-refunding-${order2.id}`,
      }),
    ).rejects.toThrow(/退款处理中/);
    expect(
      await prisma.spaceSession.count({ where: { storeId: env2.storeId } }),
    ).toBe(0);
    expect(
      (await prisma.product.findUniqueOrThrow({ where: { id: goods2.id } }))
        .stock,
    ).toBe(10);
    expect(
      await prisma.clubVoucherOrder.findUniqueOrThrow({
        where: { id: order2.id },
      }),
    ).toMatchObject({ status: 'pending', usedSessionId: null, usedAt: null });
  });
});
