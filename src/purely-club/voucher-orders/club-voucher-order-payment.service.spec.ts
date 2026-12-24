// 团购券下单幂等的回归用例：同一幂等键重复提交只能有一单，且不重复算价/下单
import { BadRequestException } from '@nestjs/common';
import type { ClubCurrentContext } from '../stores/club-stores.types';
import type { ClubNewCustomerQuotaService } from '../shared/club-new-customer-quota.service';
import type { ClubOrderIdempotencyService } from '../shared/club-order-idempotency.service';
import type { ClubOrderPreviewBreakdownService } from '../orders/club-order-preview-breakdown.service';
import type { ClubWechatJsapiService } from '../payments/club-wechat-jsapi.service';
import type { ClubWechatTransactionService } from '../payments/club-wechat-transaction.service';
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
    clubVoucherOrderIntent: {
      upsert: jest.fn(),
      createMany: jest.fn(),
      updateMany: jest.fn(),
      findUnique: jest.fn(),
    },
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
  const clubWechatTransactionService = {
    closeOrder: jest.fn(),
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
    prisma.$transaction.mockImplementation(
      async (fn: (client: unknown) => Promise<unknown>) => fn(prisma),
    );
    prisma.clubVoucherOrderIntent.upsert.mockResolvedValue({
      status: 'active',
    });
    prisma.clubVoucherOrderIntent.createMany.mockResolvedValue({ count: 1 });
    prisma.clubVoucherOrderIntent.updateMany.mockResolvedValue({ count: 1 });
    prisma.clubVoucherOrderIntent.findUnique.mockResolvedValue({
      status: 'terminated',
    });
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
      clubWechatTransactionService as unknown as ClubWechatTransactionService,
    );
    settlementService = settlementServiceInstance;
  });

  it('按幂等键只读查询本人订单：命中返回订单号与状态，未命中返回 null', async () => {
    idempotencyService.normalizeKey.mockReturnValue('idem-lookup-001');
    prisma.clubVoucherOrder.findFirst.mockResolvedValueOnce({
      orderNo: 'VC20261217000011',
      status: 'unpaid',
      paidAmountFen: 9900,
      voucherCode: null,
    });

    await expect(
      service.findOrderByIdempotencyKey(7, 'idem-lookup-001'),
    ).resolves.toEqual({ orderNo: 'VC20261217000011', status: 'unpaid' });

    idempotencyService.normalizeKey.mockReturnValue('idem-lookup-002');
    prisma.clubVoucherOrder.findFirst.mockResolvedValueOnce(null);
    await expect(
      service.findOrderByIdempotencyKey(7, 'idem-lookup-002'),
    ).resolves.toBeNull();

    idempotencyService.normalizeKey.mockReturnValue(null);
    await expect(
      service.findOrderByIdempotencyKey(7, 'bad'),
    ).resolves.toBeNull();
  });

  it('终止旧意图：无订单时持久化 terminated 状态并返回 terminated=true，迟到请求被挡在落库前', async () => {
    idempotencyService.normalizeKey.mockReturnValue('idem-terminate-001');
    prisma.clubVoucherOrder.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null);

    await expect(
      service.terminateOrderIntent(7, 'idem-terminate-001'),
    ).resolves.toEqual({ found: false, terminated: true });
    expect(prisma.clubVoucherOrderIntent.createMany).toHaveBeenCalledWith({
      data: [
        {
          userId: 7,
          idempotencyKey: 'idem-terminate-001',
          status: 'terminated',
        },
      ],
      skipDuplicates: true,
    });
    expect(prisma.clubVoucherOrderIntent.updateMany).toHaveBeenCalledWith({
      where: {
        userId: 7,
        idempotencyKey: 'idem-terminate-001',
        status: 'active',
      },
      data: { status: 'terminated' },
    });

    // 迟到的旧请求即使带着原键，也在算价/落库前被数据库中的终止状态挡住
    prisma.clubVoucherOrderIntent.upsert.mockResolvedValueOnce({
      status: 'terminated',
    });
    await expect(
      service.createVoucherOrder(currentContext, dto, 'idem-terminate-001'),
    ).rejects.toThrow('本次下单已终止');
    expect(contextService.resolveContext).not.toHaveBeenCalled();
  });

  it('终止旧意图时已有订单则返回原单，不写终止状态', async () => {
    idempotencyService.normalizeKey.mockReturnValue('idem-terminate-002');
    prisma.clubVoucherOrder.findFirst.mockResolvedValueOnce({
      orderNo: 'VC20261217000021',
      status: 'pending',
      paidAmountFen: 9900,
      voucherCode: 'V123456789',
    });

    await expect(
      service.terminateOrderIntent(7, 'idem-terminate-002'),
    ).resolves.toEqual({
      found: true,
      terminated: false,
      orderNo: 'VC20261217000021',
      status: 'pending',
    });
    expect(prisma.clubVoucherOrderIntent.createMany).not.toHaveBeenCalled();
    expect(prisma.clubVoucherOrderIntent.updateMany).not.toHaveBeenCalled();
  });

  it('终止请求等待持锁的建单事务提交：看到已落单后返回原单而非 terminated', async () => {
    idempotencyService.normalizeKey.mockReturnValue('idem-lock-001');
    // 第一次查无订单；条件更新等持锁建单提交后 count=0；复查读到已提交订单
    prisma.clubVoucherOrder.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        orderNo: 'VC20261217000031',
        status: 'unpaid',
      });
    prisma.clubVoucherOrderIntent.updateMany.mockResolvedValueOnce({
      count: 0,
    });

    await expect(
      service.terminateOrderIntent(7, 'idem-lock-001'),
    ).resolves.toEqual({
      found: true,
      terminated: false,
      orderNo: 'VC20261217000031',
      status: 'unpaid',
    });
  });

  it('旧请求建单事务发现意图已终止：在预占库存前回滚，不完成余额结算', async () => {
    idempotencyService.normalizeKey.mockReturnValue('idem-aborted-001');
    jest.spyOn(draftService, 'prepare').mockResolvedValue(draftPlan as never);
    const tx = {
      clubVoucherOrder: {
        create: jest.fn().mockResolvedValue({ id: 905 }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      clubVoucherOrderIntent: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        findUnique: jest.fn().mockResolvedValue({ status: 'terminated' }),
      },
      marketingProduct: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    prisma.$transaction.mockImplementation(
      async (fn: (client: unknown) => Promise<unknown>) => fn(tx),
    );
    const completeSpy = jest
      .spyOn(settlementService, 'completePayment')
      .mockResolvedValue({
        id: 'VC20261129000010',
        orderNo: 'VC20261129000010',
        status: 'pending',
        voucherCode: 'V123456789',
        amountFen: 9900,
      });

    await expect(
      service.createVoucherOrder(currentContext, dto, 'idem-aborted-001'),
    ).rejects.toThrow('本次下单已终止');

    expect(tx.clubVoucherOrderIntent.updateMany).toHaveBeenCalled();
    expect(tx.clubVoucherOrder.create).not.toHaveBeenCalled();
    expect(tx.marketingProduct.updateMany).not.toHaveBeenCalled();
    expect(completeSpy).not.toHaveBeenCalled();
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
          packageVersion: 0,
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
      where: {
        id: 21,
        storeId: 11,
        isActive: true,
        price: 5000,
        packageVersion: 0,
        stock: { gte: 2 },
      },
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
        findUnique: jest.fn().mockResolvedValue({
          isActive: true,
          packageVersion: 0,
          price: 5000,
          stock: 1,
        }),
      },
    };
    prisma.$transaction.mockImplementation(
      async (fn: (client: unknown) => Promise<unknown>) => fn(tx),
    );

    await expect(
      service.createVoucherOrder(currentContext, dto),
    ).rejects.toThrow('商品库存不足');

    tx.marketingProduct.findUnique.mockResolvedValueOnce({
      isActive: false,
      packageVersion: 0,
      price: 5000,
      stock: 1,
    });
    await expect(
      service.createVoucherOrder(currentContext, dto),
    ).rejects.toThrow('商品不存在或已下架');

    tx.marketingProduct.findUnique.mockResolvedValueOnce({
      isActive: true,
      packageVersion: 2,
      price: 5000,
      stock: 1,
    });
    await expect(
      service.createVoucherOrder(currentContext, dto),
    ).rejects.toThrow('商品价格或套餐已变化');

    expect(clubWechatTransactionService.closeOrder).not.toHaveBeenCalled();
  });

  it('预占库存时复核计费配置：商品改配后旧报价按报价变化拒绝', async () => {
    idempotencyService.normalizeKey.mockReturnValue(null);
    const billedPlan = {
      ...draftPlan,
      draft: {
        ...draftPlan.draft,
        context: {
          ...draftPlan.draft.context,
          product: {
            ...draftPlan.draft.context.product,
            billingMode: 'timed',
            hourlyRate: 6000,
            countdownMinutes: null,
            countdownPrice: null,
            autoCheckout: false,
          },
        },
      },
    };
    jest.spyOn(draftService, 'prepare').mockResolvedValue(billedPlan as never);
    const tx = {
      clubVoucherOrder: {
        create: jest.fn().mockResolvedValue({ id: 902 }),
      },
      marketingProduct: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        findUnique: jest.fn().mockResolvedValue({
          isActive: true,
          packageVersion: 0,
          price: 5000,
          stock: 100,
          billingMode: 'countdown',
          hourlyRate: null,
          countdownMinutes: 60,
          countdownPrice: 5000,
          autoCheckout: true,
        }),
      },
    };
    prisma.$transaction.mockImplementation(
      async (fn: (client: unknown) => Promise<unknown>) => fn(tx),
    );

    await expect(
      service.createVoucherOrder(currentContext, dto),
    ).rejects.toThrow('商品价格或套餐已变化');

    expect(tx.marketingProduct.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        id: 21,
        storeId: 11,
        isActive: true,
        price: 5000,
        packageVersion: 0,
        billingMode: 'timed',
        hourlyRate: 6000,
        countdownMinutes: null,
        countdownPrice: null,
        autoCheckout: false,
        stock: { gte: 2 },
      }),
      data: { stock: { decrement: 2 } },
    });
  });

  it('微信预下单后库存预留失败时关闭已发起的微信预下单', async () => {
    idempotencyService.normalizeKey.mockReturnValue(null);
    jest.spyOn(draftService, 'prepare').mockResolvedValue({
      ...draftPlan,
      paymentParams: {
        timeStamp: '1',
        nonceStr: 'n',
        package: 'prepay_id=wx1',
        signType: 'RSA',
        paySign: 's',
      },
    } as never);
    const tx = {
      clubVoucherOrder: {
        create: jest.fn().mockResolvedValue({ id: 901 }),
      },
      marketingProduct: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        findUnique: jest.fn().mockResolvedValue({
          isActive: false,
          packageVersion: 2,
          price: 5000,
          stock: 1,
        }),
      },
    };
    prisma.$transaction.mockImplementation(
      async (fn: (client: unknown) => Promise<unknown>) => fn(tx),
    );

    await expect(
      service.createVoucherOrder(currentContext, dto),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(clubWechatTransactionService.closeOrder).toHaveBeenCalledWith({
      storeId: 11,
      orderNo: 'VC20261129000010',
    });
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

  it('空间套餐下单：冻结空间规则/明细/适用类型/成本快照，不写餐饮明细与不预扣实物库存', async () => {
    idempotencyService.normalizeKey.mockReturnValue(null);
    const spacePackageSnapshot = {
      versionId: 9,
      version: 2,
      usage: 'space' as const,
      packageName: '欢聚套餐',
      rightsDescription: '仅限小包/中包',
      personCount: 4,
      validDays: 30,
      originalAmountFen: 50000,
      spacePolicy: 'included_minutes' as const,
      includedMinutes: 180,
      hourlyRateFen: 6000,
      referenceSpacePriceFen: 10000,
      usageNotes: '整券一次核销',
      applicableSpaceTypes: [{ spaceTypeId: 3, spaceTypeNameSnapshot: '小包' }],
      lines: [
        {
          kind: 'goods' as const,
          productId: 12,
          productName: '嘉士伯',
          unit: '瓶',
          categoryName: '啤酒',
          imageUrl: null,
          specSignature: '',
          quantityPerPack: 20,
          basePriceFen: 1200,
          specExtraAmountFen: 0,
          unitPriceFen: 1200,
          unitCostFen: 600,
          serviceMinutes: null,
          commissionServiceId: null,
          commissionServiceName: null,
          lineAmountFen: 24000,
          sortOrder: 0,
          specs: [],
        },
        {
          kind: 'service' as const,
          productId: null,
          productName: '推拿',
          unit: '次',
          categoryName: null,
          imageUrl: null,
          specSignature: '',
          quantityPerPack: 1,
          basePriceFen: 6000,
          specExtraAmountFen: 0,
          unitPriceFen: 6000,
          unitCostFen: null,
          serviceMinutes: 40,
          commissionServiceId: 7,
          commissionServiceName: '推拿提成',
          lineAmountFen: 6000,
          sortOrder: 1,
          specs: [],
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
            usage: 'space',
            packageVersion: 2,
            packageVersionId: 9,
            packageKind: 'space_fixed',
            spacePackageSnapshot,
          },
        },
        pricingBasisSnapshot: {
          usage: 'space',
          packageVersionId: 9,
        },
      },
    } as never);
    const tx = {
      clubVoucherOrder: {
        create: jest.fn().mockResolvedValue({ id: 907 }),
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
      // 整单成本 = 实物行单位成本 600 × 每份 20 × 购买 2 份 = 24000
      spacePackageCostFen: 24000,
      spaceUsageNotes: '整券一次核销',
      pricingBasisSnapshot: { usage: 'space', packageVersionId: 9 },
      spacePackageSpaceTypes: {
        create: [
          { spaceTypeId: 3, spaceTypeNameSnapshot: '小包', sortOrder: 0 },
        ],
      },
    });
    expect(createArgs.data).not.toHaveProperty('packageItems');
    const lines = (
      createArgs.data.spacePackageLines as {
        create: Array<Record<string, unknown>>;
      }
    ).create;
    expect(lines).toEqual([
      expect.objectContaining({
        kind: 'goods',
        productId: 12,
        productNameSnapshot: '嘉士伯',
        quantityPerPack: 20,
        purchaseQuantity: 2,
        totalQuantity: 40,
        unitOriginalPriceFen: 1200,
        unitCostFen: 600,
        lineOriginalAmountFen: 48000,
        sortOrder: 0,
      }),
      expect.objectContaining({
        kind: 'service',
        productId: null,
        productNameSnapshot: '推拿',
        quantityPerPack: 1,
        purchaseQuantity: 2,
        totalQuantity: 2,
        unitOriginalPriceFen: 6000,
        unitCostFen: null,
        lineOriginalAmountFen: 12000,
        serviceMinutes: 40,
        commissionServiceId: 7,
        commissionServiceNameSnapshot: '推拿提成',
        sortOrder: 1,
      }),
    ]);
    // 券份数预占照常；实物商品库存在本链路完全不触碰
    expect(tx.marketingProduct.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: 21, stock: { gte: 2 } }),
      data: { stock: { decrement: 2 } },
    });
  });
});
