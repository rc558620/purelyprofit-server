import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import type { AuthenticatedUser } from '../../purely-profit/auth/strategies/jwt.strategy';
import { PrismaService } from '../../prisma/prisma.service';
import { ClubCurrentStoreContextService } from '../stores/club-current-store-context.service';
import { ClubSelfOrderingOrderService } from './club-self-ordering-order.service';
import { ClubSelfOrderingIdempotencyService } from './club-self-ordering-order.idempotency.service';
import { ClubSelfOrderingGateService } from './club-self-ordering-order.gate.service';
import { ClubSelfOrderingPricingService } from './club-self-ordering-pricing.service';
import { ProductSpecPricingService } from '../../purely-profit/goods/products/product-spec-pricing.service';
import { MembershipDowngradeService } from '../../purely-profit/member/platform-membership/membership-downgrade.service';
import { ClubNewCustomerQuotaService } from '../shared/club-new-customer-quota.service';
import { ClubSelfOrderingWechatVerifyService } from './club-self-ordering-wechat-verify.service';
import { loadInventoryWriteContext } from '../../purely-profit/goods/inventory/inventory-stock.query';
import { buildSpecPricingStub } from './club-self-ordering-order.service.fixture';

jest.mock('../../purely-profit/goods/inventory/inventory-stock.query', () => ({
  loadInventoryWriteContext: jest.fn(),
}));

/**
 * 自助下单建单测试：
 * - 服务端重算价格、同商品合并、规格快照与幂等回放
 * - 建单时加锁预检可用库存：库存不足直接失败下不了单；建单本身不写房账、不扣库存
 * - 只查询已支付已入账（paymentStatus=paid）的「我的自助订单」
 */
describe('ClubSelfOrderingOrderService', () => {
  let service: ClubSelfOrderingOrderService;
  const loadInventoryMock = loadInventoryWriteContext as jest.Mock;

  const prisma = {
    idempotencyRecord: {
      findUnique: jest.fn(),
    },
    spaceSession: { findFirst: jest.fn() },
    product: { findMany: jest.fn() },
    selfOrder: { findFirst: jest.fn(), findMany: jest.fn() },
    space: {
      findMany: jest
        .fn()
        .mockResolvedValue([{ id: 7, name: 'A03', zone: null, type: null }]),
    },
    $transaction: jest.fn(),
  };

  const tx = {
    idempotencyRecord: { create: jest.fn(), update: jest.fn() },
    selfOrder: { create: jest.fn() },
    spaceSessionItem: { create: jest.fn(), createMany: jest.fn() },
  };

  const currentStoreContext = { requireCurrentContext: jest.fn() };
  const user = { id: 100 } as unknown as AuthenticatedUser;

  interface CreatedItem {
    productName: string;
    salePrice: number;
    costPrice: number;
    quantity: number;
    specSignature: string | null;
    specs?: {
      create: Array<{
        specOptionId: number;
        specOptionNameSnapshot: string;
        extraPriceSnapshot: number;
      }>;
    };
  }

  const lastCreatedItems = (): CreatedItem[] => {
    const calls = tx.selfOrder.create.mock.calls as unknown as Array<
      [{ data: { items: { create: CreatedItem[] } } }]
    >;
    return calls[calls.length - 1][0].data.items.create;
  };

  const downgradeService = {
    assertStoreCanOrder: jest.fn().mockResolvedValue(undefined),
  };

  const newCustomerQuota = {
    assertAvailableForOrder: jest.fn().mockResolvedValue(true),
    consumeWithinOrderTransaction: jest
      .fn()
      .mockResolvedValue({ consumed: false, remaining: 0 }),
  };

  const specPricing = buildSpecPricingStub();

  const createdOrder = {
    id: 1,
    orderNo: 'SF-test',
    storeId: 1,
    sessionId: 42,
    spaceId: 7,
    remark: null,
    itemTotalAmount: 1600,
    payableAmount: 1600,
    paymentStatus: 'unpaid',
    version: 0,
    paidAt: null,
    settledAt: null,
    createdAt: new Date('2026-09-04T00:00:00Z'),
    items: [
      {
        id: 1,
        productId: '101',
        productName: '可口可乐',
        categoryName: '酒水饮料',
        imageUrl: null,
        salePrice: 800,
        quantity: 2,
        specSignature: null,
        specs: [],
      },
    ],
  };

  const stubStock = (stock: number) => {
    loadInventoryMock.mockResolvedValue({
      products: new Map([[101, { id: 101, name: '可口可乐', stock }]]),
      frozenQty: new Map(),
      reservedQty: new Map(),
    });
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    stubStock(50);
    currentStoreContext.requireCurrentContext.mockResolvedValue({
      store: { id: 1, businessMode: 'general' },
    });
    prisma.idempotencyRecord.findUnique.mockResolvedValue(null);
    prisma.spaceSession.findFirst.mockResolvedValue({ id: 42, spaceId: 7 });
    tx.selfOrder.create.mockResolvedValue(createdOrder);
    tx.idempotencyRecord.create.mockResolvedValue({});
    tx.idempotencyRecord.update.mockResolvedValue({});
    prisma.$transaction.mockImplementation(
      (callback: (client: unknown) => Promise<unknown>) => callback(tx),
    );

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ClubSelfOrderingOrderService,
        ClubSelfOrderingIdempotencyService,
        ClubSelfOrderingGateService,
        ClubSelfOrderingPricingService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: ClubCurrentStoreContextService,
          useValue: currentStoreContext,
        },
        { provide: ProductSpecPricingService, useValue: specPricing },
        { provide: MembershipDowngradeService, useValue: downgradeService },
        { provide: ClubNewCustomerQuotaService, useValue: newCustomerQuota },
        {
          provide: ClubSelfOrderingWechatVerifyService,
          useValue: { verifyAndSettle: jest.fn().mockResolvedValue(false) },
        },
      ],
    }).compile();
    service = module.get<ClubSelfOrderingOrderService>(
      ClubSelfOrderingOrderService,
    );
  });

  it('建单成功：服务端重算金额、状态为未支付，且建单阶段不写房账', async () => {
    const result = await service.create(
      user,
      { sessionId: 42, items: [{ productId: '101', quantity: 2 }] },
      'idem-key-0001',
    );

    expect(tx.selfOrder.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          itemTotalAmount: 1600,
          payableAmount: 1600,
          paymentStatus: 'unpaid',
        }),
      }),
    );
    expect(tx.selfOrder.create.mock.calls[0][0].data).not.toHaveProperty(
      'status',
    );
    expect(tx.spaceSessionItem.createMany).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      payableAmount: 1600,
      sessionId: 42,
      paymentStatus: 'unpaid',
      settledAt: null,
    });
  });

  it('库存不足时建单直接失败（409 库存不足码），不落订单也不写房账', async () => {
    stubStock(1);

    await expect(
      service.create(
        user,
        { sessionId: 42, items: [{ productId: '101', quantity: 2 }] },
        'idem-key-stock-1',
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({
        code: 'CLUB_SELF_ORDERING_RULE_STOCK_INSUFFICIENT',
      }),
    });
    expect(tx.selfOrder.create).not.toHaveBeenCalled();
    expect(tx.spaceSessionItem.createMany).not.toHaveBeenCalled();
  });

  it('同商品不同规格共享库存：合并总量超库存时同样拦截建单', async () => {
    stubStock(3);

    await expect(
      service.create(
        user,
        {
          sessionId: 42,
          items: [
            { productId: '101', quantity: 1, specOptionIds: [11] },
            { productId: '101', quantity: 3 },
          ],
        },
        'idem-key-stock-2',
      ),
    ).rejects.toThrow('库存不足');
    expect(tx.selfOrder.create).not.toHaveBeenCalled();
  });

  it('同一商品多行时先合并数量', async () => {
    await service.create(
      user,
      {
        sessionId: 42,
        items: [
          { productId: '101', quantity: 1 },
          { productId: '101', quantity: 2 },
        ],
      },
      'idem-key-0002',
    );

    expect(tx.selfOrder.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ itemTotalAmount: 2400 }),
      }),
    );
  });

  it('幂等键缺失或过短时拒绝', async () => {
    await expect(
      service.create(
        user,
        { sessionId: 42, items: [{ productId: '101', quantity: 1 }] },
        undefined,
      ),
    ).rejects.toThrow(ConflictException);

    await expect(
      service.create(
        user,
        { sessionId: 42, items: [{ productId: '101', quantity: 1 }] },
        'short',
      ),
    ).rejects.toThrow('请提供有效的 Idempotency-Key 以创建订单');
  });

  it('命中幂等记录时回放快照，不重复建单', async () => {
    prisma.idempotencyRecord.findUnique.mockResolvedValue({
      status: 'succeeded',
      responseSnapshot: { id: 99, orderNo: 'SF-replayed' },
    });

    const result = await service.create(
      user,
      { sessionId: 42, items: [{ productId: '101', quantity: 1 }] },
      'idem-key-0003',
    );

    expect(result).toEqual({ id: 99, orderNo: 'SF-replayed' });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('会话不存在或非 active 时拒绝建单', async () => {
    prisma.spaceSession.findFirst.mockResolvedValue(null);

    await expect(
      service.create(
        user,
        { sessionId: 42, items: [{ productId: '101', quantity: 1 }] },
        'idem-key-0004',
      ),
    ).rejects.toThrow(ForbiddenException);
  });

  it('商品下架时拒绝建单', async () => {
    specPricing.priceMany.mockRejectedValueOnce(
      new NotFoundException('商品不存在或已下架'),
    );

    await expect(
      service.create(
        user,
        { sessionId: 42, items: [{ productId: '101', quantity: 1 }] },
        'idem-key-0005',
      ),
    ).rejects.toThrow(NotFoundException);
  });

  it('同商品不同规格生成两行，相同规格合并数量', async () => {
    await service.create(
      user,
      {
        sessionId: 42,
        items: [
          { productId: '101', quantity: 1, specOptionIds: [11] },
          { productId: '101', quantity: 2 },
          { productId: '101', quantity: 3 },
        ],
      },
      'idem-key-0006',
    );

    const created = lastCreatedItems();
    expect(created).toHaveLength(2);
    expect(created.map((item) => item.quantity)).toEqual([1, 5]);
    expect(created.map((item) => item.specSignature)).toEqual(['sig-11', null]);
  });

  it('规格行落库展示名、权威单价与规格明细快照', async () => {
    await service.create(
      user,
      {
        sessionId: 42,
        items: [{ productId: '101', quantity: 2, specOptionIds: [11] }],
      },
      'idem-key-0007',
    );

    const [item] = lastCreatedItems();
    expect(item).toEqual(
      expect.objectContaining({
        productName: '可口可乐（大杯）',
        salePrice: 1000,
        costPrice: 300,
      }),
    );
    expect(item.specs?.create).toEqual([
      {
        specOptionId: 11,
        specOptionNameSnapshot: '大杯',
        extraPriceSnapshot: 200,
      },
    ]);
  });

  it('幂等指纹纳入规格签名：同商品不同规格指纹不同', async () => {
    const hashOf = async (specOptionIds?: number[]): Promise<unknown> => {
      await service.create(
        user,
        {
          sessionId: 42,
          items: [{ productId: '101', quantity: 1, specOptionIds }],
        },
        'idem-key-0008',
      );
      return tx.idempotencyRecord.create.mock.calls[
        tx.idempotencyRecord.create.mock.calls.length - 1
      ][0].data.requestHash;
    };

    const plainHash = await hashOf();
    const specHash = await hashOf([11]);

    expect(plainHash).not.toBe(specHash);
  });

  it('建单前过新客额度闸门，建单成功后按本次下单门店扣减', async () => {
    await service.create(
      user,
      { sessionId: 42, items: [{ productId: '101', quantity: 1 }] },
      'idem-key-0009',
    );

    expect(newCustomerQuota.assertAvailableForOrder).toHaveBeenCalledWith(
      1,
      100,
    );
    expect(newCustomerQuota.consumeWithinOrderTransaction).toHaveBeenCalledWith(
      tx,
      1,
      100,
      null,
    );
  });

  it('新客额度耗尽时建单被拦在定价之前，不产生任何写操作', async () => {
    newCustomerQuota.assertAvailableForOrder.mockRejectedValueOnce(
      new ForbiddenException('新用户额度已用完，当前无法下单，请联系商家'),
    );

    await expect(
      service.create(
        user,
        { sessionId: 42, items: [{ productId: '101', quantity: 1 }] },
        'idem-key-0010',
      ),
    ).rejects.toThrow(ForbiddenException);

    expect(tx.selfOrder.create).not.toHaveBeenCalled();
    expect(
      newCustomerQuota.consumeWithinOrderTransaction,
    ).not.toHaveBeenCalled();
  });

  it('并发抢不到额度时整笔建单回滚：订单不成立', async () => {
    newCustomerQuota.consumeWithinOrderTransaction.mockRejectedValueOnce(
      new ForbiddenException('新用户额度已用完，当前无法下单，请联系商家'),
    );

    await expect(
      service.create(
        user,
        { sessionId: 42, items: [{ productId: '101', quantity: 1 }] },
        'idem-key-0011',
      ),
    ).rejects.toThrow(ForbiddenException);

    expect(tx.idempotencyRecord.update).not.toHaveBeenCalled();
  });

  it('my-orders 只查已支付已入账单（paymentStatus=paid），按 settledAt 表达结账进度', async () => {
    prisma.selfOrder.findMany.mockResolvedValueOnce([
      { ...createdOrder, paymentStatus: 'paid', paidAt: new Date() },
    ]);
    const res = await service.listMyOrders(user, { limit: 10 });
    const findArgs = prisma.selfOrder.findMany.mock.calls[0][0] as {
      where: Record<string, unknown>;
    };
    expect(findArgs.where).toMatchObject({
      storeId: 1,
      clubUserId: 100,
      paymentStatus: 'paid',
      deletedAt: null,
    });
    expect(findArgs.where).not.toHaveProperty('sessionId');
    expect(res.items[0]).toMatchObject({
      orderNo: 'SF-test',
      paymentStatus: 'paid',
      spaceName: 'A03',
      settledAt: null,
    });
    expect(res.items[0]).not.toHaveProperty('progressStatus');
  });
});
