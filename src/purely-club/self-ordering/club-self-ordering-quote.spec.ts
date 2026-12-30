import {
  BadRequestException,
  ForbiddenException,
  HttpStatus,
  RequestMethod,
} from '@nestjs/common';
import {
  HTTP_CODE_METADATA,
  METHOD_METADATA,
  PATH_METADATA,
} from '@nestjs/common/constants';
import { Test, TestingModule } from '@nestjs/testing';
import type { AuthenticatedUser } from '../../purely-profit/auth/strategies/jwt.strategy';
import { PrismaService } from '../../prisma/prisma.service';
import { MembershipDowngradeService } from '../../purely-profit/member/platform-membership/membership-downgrade.service';
import { ProductSpecPricingService } from '../../purely-profit/goods/products/product-spec-pricing.service';
import type {
  PriceProductSpecsBatchItem,
  PricedProductSpecs,
} from '../../purely-profit/goods/products/product-spec-pricing.service';
import { ClubNewCustomerQuotaService } from '../shared/club-new-customer-quota.service';
import { ClubCurrentStoreContextService } from '../stores/club-current-store-context.service';
import { ClubSelfOrderingController } from './club-self-ordering.controller';
import { ClubSelfOrderingOrderService } from './club-self-ordering-order.service';
import { ClubSelfOrderingIdempotencyService } from './club-self-ordering-order.idempotency.service';
import { ClubSelfOrderingGateService } from './club-self-ordering-order.gate.service';
import {
  ClubSelfOrderingPricingService,
  type SelfOrderPricingResult,
} from './club-self-ordering-pricing.service';
import { ClubSelfOrderingWechatVerifyService } from './club-self-ordering-wechat-verify.service';
import { CLUB_SELF_ORDERING_ERROR_CODE } from './club-self-ordering.errors';
import type { CreateSelfOrderDto } from './dto/create-self-order.dto';
import type { QuoteSelfOrderResponseDto } from './dto/quote-self-order.dto';

/** 规格选项字典：用于构造权威单价（基础价 800 分 + 选项加价） */
const OPTION_TABLE: Record<number, { name: string; extraPrice: number }> = {
  11: { name: '大杯', extraPrice: 200 },
  12: { name: '去冰', extraPrice: 100 },
};

const BASE_PRICE_CENTS = 800;

/** 规格定价桩：按传入规格选项计算权威单价与规格名，供真实 PricingService 合并行后调用 */
const priceOne = (item: PriceProductSpecsBatchItem): PricedProductSpecs => {
  const ids = [...new Set(item.specOptionIds ?? [])].sort(
    (left, right) => left - right,
  );
  const extra = ids.reduce(
    (sum, id) => sum + (OPTION_TABLE[id]?.extraPrice ?? 0),
    0,
  );
  const unitPriceCents = BASE_PRICE_CENTS + extra;
  const options = ids.map((id) => ({
    id,
    name: OPTION_TABLE[id]?.name ?? `选项${id}`,
    extraPrice: OPTION_TABLE[id]?.extraPrice ?? 0,
  }));
  return {
    menuProductId: ids.length > 0 ? 77 : null,
    unitPriceCents,
    costPriceCents: 300,
    profitCents: unitPriceCents - 300,
    specOptionIds: ids,
    categoryName: '酒水饮料',
    imageUrl: null,
    specNames: options.map((option) => option.name),
    specOptions: options,
    specSignature: ids.length > 0 ? `sig-${ids.join('-')}` : null,
    displayName:
      ids.length > 0
        ? `可口可乐（${options.map((option) => option.name).join('/')}）`
        : '可口可乐',
  };
};

describe('自助下单购物车服务端计价与行小计契约', () => {
  const user = { id: 100, phone: null } as unknown as AuthenticatedUser;
  const prisma = {
    selfOrder: { findFirst: jest.fn(), findMany: jest.fn(), create: jest.fn() },
    spaceSession: { findFirst: jest.fn() },
    idempotencyRecord: { findUnique: jest.fn() },
    space: { findMany: jest.fn() },
    $transaction: jest.fn(),
  };
  const tx = {
    selfOrder: { create: jest.fn() },
    idempotencyRecord: { create: jest.fn(), update: jest.fn() },
    spaceSessionItem: { create: jest.fn(), createMany: jest.fn() },
  };
  const currentStoreContext = { requireCurrentContext: jest.fn() };
  const downgradeService = { assertStoreCanOrder: jest.fn() };
  const newCustomerQuota = {
    assertAvailableForOrder: jest.fn(),
    consumeWithinOrderTransaction: jest.fn(),
  };
  const specPricing = { priceMany: jest.fn() };

  let service: ClubSelfOrderingOrderService;
  let pricingService: ClubSelfOrderingPricingService;

  const callQuote = (
    dto: CreateSelfOrderDto,
  ): Promise<QuoteSelfOrderResponseDto> =>
    (
      service as unknown as {
        quoteCart: (
          actor: AuthenticatedUser,
          input: CreateSelfOrderDto,
        ) => Promise<QuoteSelfOrderResponseDto>;
      }
    ).quoteCart(user, dto);

  const expectNoPersistence = (): void => {
    expect(prisma.selfOrder.create).not.toHaveBeenCalled();
    expect(tx.selfOrder.create).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.idempotencyRecord.findUnique).not.toHaveBeenCalled();
    expect(tx.idempotencyRecord.create).not.toHaveBeenCalled();
    expect(tx.idempotencyRecord.update).not.toHaveBeenCalled();
    expect(tx.spaceSessionItem.create).not.toHaveBeenCalled();
    expect(tx.spaceSessionItem.createMany).not.toHaveBeenCalled();
    expect(
      newCustomerQuota.consumeWithinOrderTransaction,
    ).not.toHaveBeenCalled();
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    currentStoreContext.requireCurrentContext.mockResolvedValue({
      store: { id: 1, businessMode: 'general' },
    });
    prisma.spaceSession.findFirst.mockResolvedValue({
      id: 42,
      spaceId: 7,
      createdAt: new Date('2026-12-29T10:00:00.000Z'),
    });
    downgradeService.assertStoreCanOrder.mockResolvedValue(undefined);
    newCustomerQuota.assertAvailableForOrder.mockResolvedValue(true);
    specPricing.priceMany.mockImplementation(
      (_storeId: number, batch: PriceProductSpecsBatchItem[]) =>
        Promise.resolve(batch.map(priceOne)),
    );
    prisma.space.findMany.mockResolvedValue([
      { id: 7, name: 'A03', zone: null, type: null },
    ]);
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
          useValue: { verifyAndSettle: jest.fn() },
        },
      ],
    }).compile();
    service = module.get(ClubSelfOrderingOrderService);
    pricingService = module.get(ClubSelfOrderingPricingService);
  });

  it('specOptionIds 去重升序返回，单价/行小计/合计取 pricingService 权威结果且忽略 remark', async () => {
    const dto: CreateSelfOrderDto = {
      sessionId: 42,
      remark: '备注不参与计价',
      items: [{ productId: '101', quantity: 2, specOptionIds: [12, 11, 12] }],
    };
    const expected: SelfOrderPricingResult = await pricingService.priceItems(
      1,
      dto.items,
    );

    const result = await callQuote(dto);

    expect(result).toEqual({
      itemTotalAmount: 2200,
      payableAmount: 2200,
      items: [
        {
          productId: '101',
          specOptionIds: [11, 12],
          specNames: ['大杯', '去冰'],
          quantity: 2,
          unitPriceAmount: 1100,
          lineTotalAmount: 2200,
        },
      ],
    });
    expect(result.itemTotalAmount).toBe(expected.itemTotalAmount);
    expect(result.payableAmount).toBe(expected.payableAmount);
    expect(result).not.toHaveProperty('remark');
    expect(specPricing.priceMany).toHaveBeenCalledWith(1, [
      { productId: 101, specOptionIds: [11, 12] },
    ]);
    expect(newCustomerQuota.assertAvailableForOrder).toHaveBeenCalledWith(
      1,
      100,
    );
    expectNoPersistence();
  });

  it('合并后单行数量不超过 999 正常计价；同商品同规格多行合并超 999 拒绝且不查价不落库', async () => {
    const validDto: CreateSelfOrderDto = {
      sessionId: 42,
      items: [
        { productId: '101', quantity: 500, specOptionIds: [11] },
        { productId: '101', quantity: 499, specOptionIds: [11] },
      ],
    };
    const valid = await callQuote(validDto);
    expect(valid.items[0]?.quantity).toBe(999);

    specPricing.priceMany.mockClear();
    const overflowDto: CreateSelfOrderDto = {
      sessionId: 42,
      items: [
        { productId: '101', quantity: 999, specOptionIds: [12, 11] },
        { productId: '101', quantity: 1, specOptionIds: [11, 12] },
      ],
    };
    await expect(callQuote(overflowDto)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(specPricing.priceMany).not.toHaveBeenCalled();
    expectNoPersistence();
  });

  it('同商品同规格多行合并数量，不同规格分行，合计等于 pricingService 结果', async () => {
    const dto: CreateSelfOrderDto = {
      sessionId: 42,
      items: [
        { productId: '101', quantity: 1, specOptionIds: [11] },
        { productId: '101', quantity: 2, specOptionIds: [11] },
        { productId: '101', quantity: 2 },
        { productId: '101', quantity: 1, specOptionIds: [12, 11] },
      ],
    };
    const expected = await pricingService.priceItems(1, dto.items);

    const result = await callQuote(dto);

    expect(result.items).toHaveLength(3);
    expect(result.items).toEqual([
      {
        productId: '101',
        specOptionIds: [11],
        specNames: ['大杯'],
        quantity: 3,
        unitPriceAmount: 1000,
        lineTotalAmount: 3000,
      },
      {
        productId: '101',
        specOptionIds: [],
        specNames: [],
        quantity: 2,
        unitPriceAmount: 800,
        lineTotalAmount: 1600,
      },
      {
        productId: '101',
        specOptionIds: [11, 12],
        specNames: ['大杯', '去冰'],
        quantity: 1,
        unitPriceAmount: 1100,
        lineTotalAmount: 1100,
      },
    ]);
    expect(result.itemTotalAmount).toBe(5700);
    expect(result.payableAmount).toBe(5700);
    expect(result.itemTotalAmount).toBe(expected.itemTotalAmount);
    expect(result.payableAmount).toBe(expected.payableAmount);
    for (const line of result.items) {
      expect(line.lineTotalAmount).toBe(line.unitPriceAmount * line.quantity);
    }
    expectNoPersistence();
  });

  it('会话非 active 或不存在时拒绝计价，透传会话错误且不定价、不落库', async () => {
    prisma.spaceSession.findFirst.mockResolvedValueOnce(null);

    await expect(
      callQuote({
        sessionId: 42,
        items: [{ productId: '101', quantity: 1 }],
      }),
    ).rejects.toMatchObject({
      status: HttpStatus.FORBIDDEN,
      response: expect.objectContaining({
        code: CLUB_SELF_ORDERING_ERROR_CODE.AUTH_SESSION_UNAVAILABLE,
      }),
    });
    expect(prisma.spaceSession.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 42, storeId: 1, status: 'active' },
      }),
    );
    expect(specPricing.priceMany).not.toHaveBeenCalled();
    expectNoPersistence();
  });

  it('餐饮门店拒绝计价，原样透传业态错误，不查会话、不定价、不落库', async () => {
    currentStoreContext.requireCurrentContext.mockResolvedValueOnce({
      store: { id: 1, businessMode: 'catering' },
    });

    await expect(
      callQuote({
        sessionId: 42,
        items: [{ productId: '101', quantity: 1 }],
      }),
    ).rejects.toMatchObject({
      status: HttpStatus.FORBIDDEN,
      response: {
        code: CLUB_SELF_ORDERING_ERROR_CODE.RULE_BUSINESS_MODE_CATERING,
        message: '餐饮门店请使用扫码点餐',
      },
    });
    expect(prisma.spaceSession.findFirst).not.toHaveBeenCalled();
    expect(specPricing.priceMany).not.toHaveBeenCalled();
    expectNoPersistence();
  });

  it('新客额度只读预检拒绝时不定价、不扣减额度、不落库', async () => {
    newCustomerQuota.assertAvailableForOrder.mockRejectedValueOnce(
      new ForbiddenException('新用户额度已用完，当前无法下单，请联系商家'),
    );

    await expect(
      callQuote({
        sessionId: 42,
        items: [{ productId: '101', quantity: 1 }],
      }),
    ).rejects.toThrow(ForbiddenException);
    expect(specPricing.priceMany).not.toHaveBeenCalled();
    expectNoPersistence();
  });

  it('控制器挂载 POST cart/quote，HTTP 状态码为 200 并调用 orderService.quoteCart', async () => {
    const expected: QuoteSelfOrderResponseDto = {
      itemTotalAmount: 800,
      payableAmount: 800,
      items: [
        {
          productId: '101',
          specOptionIds: [],
          specNames: [],
          quantity: 1,
          unitPriceAmount: 800,
          lineTotalAmount: 800,
        },
      ],
    };
    const orderServiceMock = {
      quoteCart: jest.fn().mockResolvedValue(expected),
    };
    const controller = new ClubSelfOrderingController(
      {} as never,
      orderServiceMock as never,
      {} as never,
      {} as never,
    );
    const prototype = ClubSelfOrderingController.prototype as unknown as Record<
      string,
      unknown
    >;
    const method = prototype.quoteCart;
    expect(typeof method).toBe('function');
    expect(Reflect.getMetadata(PATH_METADATA, ClubSelfOrderingController)).toBe(
      'club/self-ordering',
    );
    expect(Reflect.getMetadata(PATH_METADATA, method as object)).toBe(
      'cart/quote',
    );
    expect(Reflect.getMetadata(METHOD_METADATA, method as object)).toBe(
      RequestMethod.POST,
    );
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, method as object)).toBe(
      HttpStatus.OK,
    );
    expect(
      Reflect.getMetadata('THROTTLER:LIMITdefault', method as object),
    ).toBe(300);
    expect(Reflect.getMetadata('THROTTLER:TTLdefault', method as object)).toBe(
      60_000,
    );

    const dto: CreateSelfOrderDto = {
      sessionId: 42,
      items: [{ productId: '101', quantity: 1 }],
    };
    const result = await (
      controller as unknown as {
        quoteCart: (
          actor: AuthenticatedUser,
          input: CreateSelfOrderDto,
        ) => Promise<QuoteSelfOrderResponseDto>;
      }
    ).quoteCart(user, dto);

    expect(result).toEqual(expected);
    expect(orderServiceMock.quoteCart).toHaveBeenCalledWith(user, dto);
  });
});
