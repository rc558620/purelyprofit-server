// 团购券下单幂等的回归用例：同一幂等键重复提交只能有一单，且不重复算价/下单
import { BadRequestException } from '@nestjs/common';
import type { ClubCurrentContext } from '../stores/club-stores.types';
import type { ClubNewCustomerQuotaService } from '../shared/club-new-customer-quota.service';
import type { ClubOrderIdempotencyService } from '../shared/club-order-idempotency.service';
import type { ClubOrderPreviewBreakdownService } from '../orders/club-order-preview-breakdown.service';
import type { ClubWechatJsapiService } from '../payments/club-wechat-jsapi.service';
import type { ClubWechatOpenidService } from '../payments/club-wechat-openid.service';
import type { ClubPaymentModeService } from '../payments/club-payment-mode.service';
import type { CacheInvalidatorService } from '../../redis/cache-invalidator.service';
import type { PrismaService } from '../../prisma/prisma.service';
import type { ScanOrderingRealtimeService } from '../scan-ordering/scan-ordering-realtime.service';
import { ClubVoucherOrderDraftService } from './club-voucher-order-draft.service';
import { ClubVoucherOrderPaymentService } from './club-voucher-order-payment.service';
import { ClubVoucherOrderSettlementService } from './club-voucher-order-settlement.service';
import type { ClubVoucherOrderContextService } from './club-voucher-order-context.service';
import type { CreateClubVoucherOrderDto } from './dto/club-voucher-order.dto';

describe('ClubVoucherOrderPaymentService 幂等', () => {
  const prisma = {
    // findMany：落账事务外的券码批量查重（一次 IN 查询挑候选码）
    clubVoucherOrder: { findFirst: jest.fn(), findMany: jest.fn() },
    // 落账走 $transaction，这里只用于证明确实进入了落账流程
    $transaction: jest.fn(),
  };
  const clubPaymentModeService = {
    isManualConfirmPaidAllowed: jest.fn(),
  };
  const contextService = {
    resolveContext: jest.fn(),
  };
  const clubWechatJsapiService = {
    createJsapiPaymentParams: jest.fn(),
  };
  const breakdownService = { build: jest.fn() };
  const realtimeService = { emitVoucherOrderPaid: jest.fn() };
  const cacheInvalidatorService = {
    invalidateMarketingOverview: jest.fn(),
    invalidateMembersDerived: jest.fn(),
    invalidateMarketingCustomerDerived: jest.fn(),
  };
  const quotaService = { consumeWithinOrderTransaction: jest.fn() };
  const clubWechatOpenidService = {
    resolveOpenid: jest.fn(),
  };
  const idempotencyService = {
    normalizeKey: jest.fn(),
    findOrderNo: jest.fn(),
    reserve: jest.fn(),
    release: jest.fn(),
  };

  const currentContext = {
    user: { id: 7, phone: '13800000000' },
  } as unknown as ClubCurrentContext;
  const dto = {
    storeId: 11,
    productId: 21,
    quantity: 1,
  } as unknown as CreateClubVoucherOrderDto;

  let service: ClubVoucherOrderPaymentService;
  let draftService: ClubVoucherOrderDraftService;
  let settlementService: ClubVoucherOrderSettlementService;

  beforeEach(() => {
    jest.clearAllMocks();
    // 券码候选全部可用：事务外一次批量查重即可确定
    prisma.clubVoucherOrder.findMany.mockResolvedValue([]);
    // 算价与落账已拆到独立 service：与下单服务共用同一批 mock，
    // 因此「进入落账事务」的断言仍然观察的是同一个 prisma.$transaction
    const settlementServiceInstance = new ClubVoucherOrderSettlementService(
      prisma as unknown as PrismaService,
      clubPaymentModeService as unknown as ClubPaymentModeService,
      cacheInvalidatorService as unknown as CacheInvalidatorService,
      realtimeService as unknown as ScanOrderingRealtimeService,
    );
    draftService = new ClubVoucherOrderDraftService(
      contextService as unknown as ClubVoucherOrderContextService,
      breakdownService as unknown as ClubOrderPreviewBreakdownService,
      quotaService as unknown as ClubNewCustomerQuotaService,
      clubPaymentModeService as unknown as ClubPaymentModeService,
      clubWechatOpenidService as unknown as ClubWechatOpenidService,
      clubWechatJsapiService as unknown as ClubWechatJsapiService,
    );
    service = new ClubVoucherOrderPaymentService(
      prisma as unknown as PrismaService,
      idempotencyService as unknown as ClubOrderIdempotencyService,
      draftService,
      settlementServiceInstance,
    );
    settlementService = settlementServiceInstance;
  });

  it('幂等键命中已建订单时直接复用，不再算价与微信下单', async () => {
    idempotencyService.normalizeKey.mockReturnValue('idem-voucher-001');
    prisma.clubVoucherOrder.findFirst.mockResolvedValue({
      orderNo: 'VC20261025000001',
      status: 'unpaid',
      paidAmountFen: 9900,
      voucherCode: null,
    });

    const result = await service.createVoucherOrder(
      currentContext,
      dto,
      'idem-voucher-001',
    );

    expect(result).toEqual(
      expect.objectContaining({
        orderNo: 'VC20261025000001',
        amountFen: 9900,
        reused: true,
      }),
    );
    // 复用不应产生第二笔支付参数，也不应重新解析商品/算价
    expect(result.paymentParams).toBeUndefined();
    expect(contextService.resolveContext).not.toHaveBeenCalled();
    expect(idempotencyService.reserve).not.toHaveBeenCalled();
  });

  it('未带幂等键时不做复用查询，保持旧行为', async () => {
    idempotencyService.normalizeKey.mockReturnValue(null);
    // 走到解析商品即抛错，用于证明没有命中幂等分支（不会去查库）
    contextService.resolveContext.mockRejectedValue(
      new Error('resolve-context-stub'),
    );

    await expect(
      service.createVoucherOrder(currentContext, dto),
    ).rejects.toThrow('resolve-context-stub');

    expect(prisma.clubVoucherOrder.findFirst).not.toHaveBeenCalled();
  });

  it('手动确认支付被闸门关闭时直接拒绝，且不查订单', async () => {
    clubPaymentModeService.isManualConfirmPaidAllowed.mockResolvedValue(false);

    await expect(
      service.confirmOrderPaid(currentContext, 'VC20261025000001'),
    ).rejects.toThrow('当前环境未开启手动确认支付');

    expect(prisma.clubVoucherOrder.findFirst).not.toHaveBeenCalled();
  });

  it('测试模式允许手动确认支付时进入落账事务', async () => {
    clubPaymentModeService.isManualConfirmPaidAllowed.mockResolvedValue(true);
    prisma.clubVoucherOrder.findFirst.mockResolvedValue({
      id: 1,
      orderNo: 'VC20261025000001',
      paidAmountFen: 9900,
    });
    prisma.$transaction.mockRejectedValue(new Error('settle-probe'));

    await expect(
      service.confirmOrderPaid(currentContext, 'VC20261025000001'),
    ).rejects.toThrow('settle-probe');

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });

  const draftPlan = {
    draft: {
      context: {
        store: { id: 11 },
        product: {
          id: 21,
          name: '双人套餐',
          price: 5000,
          originalPrice: 6000,
          costPrice: null,
          categoryName: '餐饮',
        },
        customer: { id: 3 },
      },
      quantity: 2,
      personCount: 2,
      orderNo: 'VC20261129000010',
      guestName: '张三',
      guestPhone: null,
      breakdownItems: [],
      paymentMethod: 'wechat' as const,
      pricing: {
        originalAmountFen: 12000,
        paidAmountFen: 9900,
        pointsDeductFen: 0,
        pointsUsed: 0,
      },
      remark: undefined,
    },
    paymentParams: undefined,
    collectionIdentity: { spMchId: '1004668090', subMchId: '1004782093' },
  };

  it('建单在同一事务内原子预留库存，并把预留量落到订单行', async () => {
    idempotencyService.normalizeKey.mockReturnValue(null);
    jest.spyOn(draftService, 'prepare').mockResolvedValue(draftPlan as never);
    const tx = {
      clubVoucherOrder: {
        create: jest.fn().mockResolvedValue({ id: 900 }),
      },
      marketingProduct: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    prisma.$transaction.mockImplementation(
      async (fn: (client: unknown) => Promise<unknown>) => fn(tx),
    );

    await expect(
      service.createVoucherOrder(currentContext, dto),
    ).resolves.toEqual(
      expect.objectContaining({
        orderNo: 'VC20261129000010',
        status: 'unpaid',
      }),
    );

    expect(tx.clubVoucherOrder.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ stockReservedQuantity: 2 }),
      }),
    );
    expect(tx.marketingProduct.updateMany).toHaveBeenCalledWith({
      where: { id: 21, storeId: 11, stock: { gte: 2 } },
      data: { stock: { decrement: 2 } },
    });
  });

  it('建单即落预下单收款主体：回调缺失 sp_mch_id 时仍有对账与退款依据', async () => {
    idempotencyService.normalizeKey.mockReturnValue(null);
    jest.spyOn(draftService, 'prepare').mockResolvedValue(draftPlan as never);
    const tx = {
      clubVoucherOrder: {
        create: jest.fn().mockResolvedValue({ id: 903 }),
      },
      marketingProduct: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    prisma.$transaction.mockImplementation(
      async (fn: (client: unknown) => Promise<unknown>) => fn(tx),
    );

    await service.createVoucherOrder(currentContext, dto);

    expect(tx.clubVoucherOrder.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          spMchId: '1004668090',
          subMchId: '1004782093',
        }),
      }),
    );
  });

  it('余额支付没有微信交易：建单不写收款主体，不用门店配置充数', async () => {
    idempotencyService.normalizeKey.mockReturnValue(null);
    jest.spyOn(draftService, 'prepare').mockResolvedValue({
      ...draftPlan,
      draft: { ...draftPlan.draft, paymentMethod: 'balance' },
      collectionIdentity: null,
    } as never);
    const tx = {
      clubVoucherOrder: {
        create: jest.fn().mockResolvedValue({ id: 904 }),
      },
      marketingProduct: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    prisma.$transaction.mockImplementation(
      async (fn: (client: unknown) => Promise<unknown>) => fn(tx),
    );
    // 余额结算本身有独立用例覆盖，这里只关心建单入参
    jest.spyOn(settlementService, 'completePayment').mockResolvedValue({
      id: 'VC20261129000010',
      orderNo: 'VC20261129000010',
      status: 'pending',
      voucherCode: 'V123456789',
      amountFen: 9900,
    });

    await service.createVoucherOrder(currentContext, dto);

    const createArgs = tx.clubVoucherOrder.create.mock.calls[0][0] as {
      data: Record<string, unknown>;
    };
    expect(createArgs.data).not.toHaveProperty('spMchId');
    expect(createArgs.data).not.toHaveProperty('subMchId');
  });

  it('零元订单选择微信支付：不走微信收银台，建单后直接结算并返回已支付券码', async () => {
    idempotencyService.normalizeKey.mockReturnValue(null);
    jest.spyOn(draftService, 'prepare').mockResolvedValue({
      ...draftPlan,
      draft: {
        ...draftPlan.draft,
        pricing: {
          ...draftPlan.draft.pricing,
          paidAmountFen: 0,
          pointsDeductFen: 9900,
          pointsUsed: 100,
        },
      },
      paymentParams: undefined,
      collectionIdentity: null,
    } as never);
    const tx = {
      clubVoucherOrder: {
        create: jest.fn().mockResolvedValue({ id: 906 }),
        update: jest.fn().mockResolvedValue({}),
      },
      marketingProduct: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      marketingCustomer: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      marketingPointsRecord: { create: jest.fn().mockResolvedValue({}) },
    };
    prisma.$transaction.mockImplementation(
      async (fn: (client: unknown) => Promise<unknown>) => fn(tx),
    );
    jest.spyOn(settlementService, 'completePayment').mockResolvedValue({
      id: 'VC20261129000010',
      orderNo: 'VC20261129000010',
      status: 'pending',
      voucherCode: 'V123456789',
      amountFen: 0,
    });

    const result = await service.createVoucherOrder(currentContext, dto);

    expect(settlementService.completePayment).toHaveBeenCalledWith(906, 0);
    expect(result).toEqual({
      id: 'VC20261129000010',
      orderNo: 'VC20261129000010',
      voucherCode: 'V123456789',
      status: 'pending',
      amountFen: 0,
    });
    expect(result).not.toHaveProperty('paymentParams');
  });

  it('库存预留失败（并发抢走最后一件）时整单回滚，不产生订单', async () => {
    idempotencyService.normalizeKey.mockReturnValue(null);
    jest.spyOn(draftService, 'prepare').mockResolvedValue(draftPlan as never);
    const tx = {
      clubVoucherOrder: {
        create: jest.fn().mockResolvedValue({ id: 901 }),
      },
      marketingProduct: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    };
    prisma.$transaction.mockImplementation(
      async (fn: (client: unknown) => Promise<unknown>) => fn(tx),
    );

    await expect(
      service.createVoucherOrder(currentContext, dto),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('积分抵扣在建单时原子预占，并写下预占标记', async () => {
    idempotencyService.normalizeKey.mockReturnValue(null);
    jest.spyOn(draftService, 'prepare').mockResolvedValue({
      ...draftPlan,
      draft: {
        ...draftPlan.draft,
        pricing: {
          ...draftPlan.draft.pricing,
          pointsDeductFen: 500,
          pointsUsed: 100,
        },
      },
    } as never);
    const tx = {
      clubVoucherOrder: {
        create: jest.fn().mockResolvedValue({ id: 902 }),
        update: jest.fn().mockResolvedValue({}),
      },
      marketingProduct: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      marketingCustomer: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      marketingPointsRecord: { create: jest.fn().mockResolvedValue({}) },
    };
    prisma.$transaction.mockImplementation(
      async (fn: (client: unknown) => Promise<unknown>) => fn(tx),
    );

    await service.createVoucherOrder(currentContext, dto);

    // 与库存同口径：建单即扣，扣不到就整单回滚，杜绝「两单共用同一份积分」
    expect(tx.marketingCustomer.updateMany).toHaveBeenCalledWith({
      where: { id: 3, points: { gte: 100 } },
      data: { points: { decrement: 100 } },
    });
    expect(tx.marketingPointsRecord.create).toHaveBeenCalled();
    expect(tx.clubVoucherOrder.update).toHaveBeenCalledWith({
      where: { id: 902 },
      data: { pointsReservedAt: expect.any(Date) },
    });
  });

  it('积分被并发花掉时建单失败，用户不会去付一笔注定落不了账的钱', async () => {
    idempotencyService.normalizeKey.mockReturnValue(null);
    jest.spyOn(draftService, 'prepare').mockResolvedValue({
      ...draftPlan,
      draft: {
        ...draftPlan.draft,
        pricing: {
          ...draftPlan.draft.pricing,
          pointsDeductFen: 500,
          pointsUsed: 100,
        },
      },
    } as never);
    const tx = {
      clubVoucherOrder: {
        create: jest.fn().mockResolvedValue({ id: 904 }),
        update: jest.fn().mockResolvedValue({}),
      },
      marketingProduct: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      marketingCustomer: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      marketingPointsRecord: { create: jest.fn() },
    };
    prisma.$transaction.mockImplementation(
      async (fn: (client: unknown) => Promise<unknown>) => fn(tx),
    );

    await expect(
      service.createVoucherOrder(currentContext, dto),
    ).rejects.toThrow('积分不足或已被并发抵扣');
    // 事务整体回滚：没有预占标记，也没有积分流水
    expect(tx.clubVoucherOrder.update).not.toHaveBeenCalled();
    expect(tx.marketingPointsRecord.create).not.toHaveBeenCalled();
  });

  it('余额结算失败时立即释放库存与积分预占，不等 30 分钟过期扫描', async () => {
    idempotencyService.normalizeKey.mockReturnValue(null);
    jest.spyOn(draftService, 'prepare').mockResolvedValue({
      ...draftPlan,
      draft: { ...draftPlan.draft, paymentMethod: 'balance' as const },
    } as never);
    const tx = {
      clubVoucherOrder: {
        create: jest.fn().mockResolvedValue({ id: 903 }),
        update: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      marketingProduct: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      marketingCustomer: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn().mockResolvedValue({}),
      },
      marketingPointsRecord: { create: jest.fn().mockResolvedValue({}) },
    };
    prisma.$transaction.mockImplementation(
      async (fn: (client: unknown) => Promise<unknown>) => fn(tx),
    );
    prisma.clubVoucherOrder.findFirst.mockResolvedValue({
      id: 903,
      orderNo: 'VC20261129000010',
      storeId: 11,
      customerId: 3,
      productId: 21,
      productName: '双人套餐',
      status: 'unpaid',
      stockReservedQuantity: 2,
      pointsUsed: 100,
      pointsReservedAt: new Date('2026-11-29T00:00:00.000Z'),
    });
    jest
      .spyOn(settlementService, 'completePayment')
      .mockRejectedValueOnce(new BadRequestException('余额不足'));

    await expect(
      service.createVoucherOrder(currentContext, dto),
    ).rejects.toThrow('余额不足');

    expect(tx.clubVoucherOrder.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'expired',
          stockReservedQuantity: 0,
        }),
      }),
    );
    expect(tx.marketingProduct.updateMany).toHaveBeenCalledWith({
      where: { id: 21 },
      data: { stock: { increment: 2 } },
    });
    expect(tx.marketingCustomer.update).toHaveBeenCalledWith({
      where: { id: 3 },
      data: { points: { increment: 100 } },
    });
  });

  it('餐饮套餐下单：同事务冻结用途、套餐版本、有效期与展开明细快照', async () => {
    idempotencyService.normalizeKey.mockReturnValue(null);
    const packageSnapshot = {
      versionId: 5,
      version: 2,
      usage: 'scan_ordering' as const,
      packageName: '双人套餐',
      rightsDescription: '到店出示券码由店员核销',
      personCount: 2,
      validDays: 7,
      originalAmountFen: 12800,
      items: [
        {
          menuProductId: 12,
          menuProductName: '招牌牛肉面',
          categoryName: '主食',
          basePriceFen: 2200,
          specExtraAmountFen: 200,
          unitPriceFen: 2400,
          quantity: 2,
          lineAmountFen: 4800,
          sortOrder: 0,
          specs: [
            {
              specOptionId: 11,
              groupName: '份量',
              name: '大份',
              extraPriceFen: 200,
              sortOrder: 0,
            },
          ],
        },
      ],
    };
    jest.spyOn(draftService, 'prepare').mockResolvedValue({
      ...draftPlan,
      draft: {
        ...draftPlan.draft,
        context: {
          ...draftPlan.draft.context,
          product: {
            ...draftPlan.draft.context.product,
            usage: 'scan_ordering',
            packageVersion: 2,
            packageSnapshot,
          },
        },
        pricingBasisSnapshot: {
          usage: 'scan_ordering',
          packageVersionId: 5,
          packageVersion: 2,
        },
      },
    } as never);
    const tx = {
      clubVoucherOrder: {
        create: jest.fn().mockResolvedValue({ id: 905 }),
      },
      marketingProduct: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    prisma.$transaction.mockImplementation(
      async (fn: (client: unknown) => Promise<unknown>) => fn(tx),
    );

    await service.createVoucherOrder(currentContext, dto);

    const createArgs = tx.clubVoucherOrder.create.mock.calls[0][0] as {
      data: Record<string, unknown>;
    };
    expect(createArgs.data).toMatchObject({
      usage: 'scan_ordering',
      packageVersionId: 5,
      packageVersion: 2,
      packageName: '双人套餐',
      rightsDescription: '到店出示券码由店员核销',
      validDaysSnapshot: 7,
      pricingBasisSnapshot: {
        usage: 'scan_ordering',
        packageVersionId: 5,
      },
      packageItems: {
        create: [
          expect.objectContaining({
            menuProductId: 12,
            quantityPerPack: 2,
            purchaseQuantity: 2,
            totalQuantity: 4,
            unitOriginalPriceFen: 2400,
            lineOriginalAmountFen: 9600,
            specs: {
              create: [
                expect.objectContaining({
                  specOptionId: 11,
                  specOptionNameSnapshot: '大份',
                }),
              ],
            },
          }),
        ],
      },
    });
  });
});
