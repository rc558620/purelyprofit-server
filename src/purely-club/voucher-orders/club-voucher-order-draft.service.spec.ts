/**
 * 券订单「预下单收款主体」回归：建单落库的 sp_mch_id / sub_mch_id 必须来自
 * 真正发起预下单的那一次身份解析，且未走微信预下单时不得编造商户号。
 */
import type { ClubCurrentContext } from '../stores/club-stores.types';
import type { ClubNewCustomerQuotaService } from '../shared/club-new-customer-quota.service';
import type { ClubOrderPreviewBreakdownService } from '../orders/club-order-preview-breakdown.service';
import type { ClubPaymentModeService } from '../payments/club-payment-mode.service';
import type { ClubWechatJsapiService } from '../payments/club-wechat-jsapi.service';
import type { ClubWechatOpenidService } from '../payments/club-wechat-openid.service';
import type { ClubVoucherOrderContextService } from './club-voucher-order-context.service';
import type { CreateClubVoucherOrderDto } from './dto/club-voucher-order.dto';
import { buildVoucherOrderQuoteVersion } from './club-voucher-order-quote.helper';
import {
  ClubVoucherOrderDraftService,
  type VoucherOrderDraftPreparation,
} from './club-voucher-order-draft.service';

describe('ClubVoucherOrderDraftService 预下单收款主体', () => {
  const contextService = {
    resolveContext: jest.fn(),
    resolvePricing: jest.fn(),
    assertSpacePackageOrderable: jest.fn(),
  };
  const breakdownService = { build: jest.fn() };
  const quotaService = { assertAvailableForOrder: jest.fn() };
  const clubPaymentModeService = { isManualConfirmPaidAllowed: jest.fn() };
  const openidService = { resolveOpenid: jest.fn() };
  const jsapiService = {
    resolvePayableTargetOrThrow: jest.fn(),
    createJsapiPaymentParams: jest.fn(),
  };

  const currentContext = {
    user: { id: 7, phone: '13800000000' },
  } as unknown as ClubCurrentContext;
  const dto = {
    storeId: 11,
    productId: 21,
    quantity: 1,
    openid: 'openid-1',
  } as unknown as CreateClubVoucherOrderDto;

  const draft = {
    context: {
      store: { id: 11 },
      product: { id: 21, name: '双人套餐' },
      customer: { id: 3, balance: 100_000 },
    },
    quantity: 1,
    personCount: 1,
    pricing: { paidAmountFen: 9900 },
    orderNo: 'VC20261203000010',
    guestName: '张三',
    guestPhone: null,
    breakdownItems: [],
    paymentMethod: 'wechat',
    remark: undefined,
  } as unknown as VoucherOrderDraftPreparation;

  let service: ClubVoucherOrderDraftService;

  const stubDraft = (
    patch: Partial<VoucherOrderDraftPreparation> = {},
  ): void => {
    jest
      .spyOn(
        service as unknown as {
          buildDraft: () => Promise<VoucherOrderDraftPreparation>;
        },
        'buildDraft',
      )
      .mockResolvedValue({
        ...draft,
        ...patch,
      } as VoucherOrderDraftPreparation);
  };

  beforeEach(() => {
    jest.clearAllMocks();
    contextService.assertSpacePackageOrderable.mockResolvedValue(undefined);
    breakdownService.build.mockReturnValue([]);
    clubPaymentModeService.isManualConfirmPaidAllowed.mockResolvedValue(false);
    openidService.resolveOpenid.mockResolvedValue('openid-1');
    jsapiService.resolvePayableTargetOrThrow.mockResolvedValue({
      mode: 'partner',
      signMchId: '1004668090',
      settleMchId: '1004782093',
      appId: 'wx_sp_appid',
      notifyUrl: 'https://api.chunlibao.cn/api/club/payments/wechat/callback',
    });
    jsapiService.createJsapiPaymentParams.mockResolvedValue({
      timeStamp: '1',
      nonceStr: 'n',
      package: 'prepay_id=wx1',
      signType: 'RSA',
      paySign: 's',
    });

    service = new ClubVoucherOrderDraftService(
      contextService as unknown as ClubVoucherOrderContextService,
      breakdownService as unknown as ClubOrderPreviewBreakdownService,
      quotaService as unknown as ClubNewCustomerQuotaService,
      clubPaymentModeService as unknown as ClubPaymentModeService,
      openidService as unknown as ClubWechatOpenidService,
      jsapiService as unknown as ClubWechatJsapiService,
    );
  });

  it('微信预下单：收款身份只解析一次，并回传给建单落库', async () => {
    stubDraft();

    const plan = await service.prepare(currentContext, dto);

    expect(jsapiService.resolvePayableTargetOrThrow).toHaveBeenCalledTimes(1);
    expect(jsapiService.resolvePayableTargetOrThrow).toHaveBeenCalledWith(11);
    expect(jsapiService.createJsapiPaymentParams).toHaveBeenCalledWith(
      expect.objectContaining({
        orderNo: 'VC20261203000010',
        target: expect.objectContaining({
          signMchId: '1004668090',
          settleMchId: '1004782093',
        }),
      }),
    );
    expect(plan.collectionIdentity).toEqual({
      spMchId: '1004668090',
      subMchId: '1004782093',
    });
  });

  it('余额支付：不预下单，也不落任何商户号', async () => {
    stubDraft({ paymentMethod: 'balance' });

    const plan = await service.prepare(currentContext, dto);

    expect(jsapiService.resolvePayableTargetOrThrow).not.toHaveBeenCalled();
    expect(jsapiService.createJsapiPaymentParams).not.toHaveBeenCalled();
    expect(plan.collectionIdentity).toBeNull();
  });

  it('测试模式（手动确认支付）：不预下单，也不落任何商户号', async () => {
    clubPaymentModeService.isManualConfirmPaidAllowed.mockResolvedValue(true);
    stubDraft();

    const plan = await service.prepare(currentContext, dto);

    expect(jsapiService.resolvePayableTargetOrThrow).not.toHaveBeenCalled();
    expect(plan.collectionIdentity).toBeNull();
  });

  it('实付 0 元选择微信支付：不预下单、不落商户号，由服务端直接结算', async () => {
    stubDraft({ pricing: { paidAmountFen: 0 } } as never);

    const plan = await service.prepare(currentContext, dto);

    expect(jsapiService.resolvePayableTargetOrThrow).not.toHaveBeenCalled();
    expect(jsapiService.createJsapiPaymentParams).not.toHaveBeenCalled();
    expect(plan.paymentParams).toBeUndefined();
    expect(plan.collectionIdentity).toBeNull();
  });

  it('解析不到 openid 时不调起真实支付，同样不落商户号', async () => {
    openidService.resolveOpenid.mockResolvedValue(null);
    stubDraft();

    const plan = await service.prepare(currentContext, dto);

    expect(jsapiService.resolvePayableTargetOrThrow).not.toHaveBeenCalled();
    expect(plan.paymentParams).toBeUndefined();
    expect(plan.collectionIdentity).toBeNull();
  });

  const buildCateringContext = (perPackQuantity: number) => ({
    store: { id: 11, name: '测试门店' },
    customer: { id: 3, balance: 100_000 },
    clubUserId: 7,
    phone: '13800000000',
    product: {
      id: 21,
      name: '双人套餐',
      categoryName: '套餐',
      price: 8800,
      originalPrice: 12800,
      costPrice: null,
      image: null,
      stock: 10,
      personCount: 2,
      validDays: 7,
      usage: 'scan_ordering' as const,
      packageVersion: 2,
      packageSnapshot: {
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
            quantity: perPackQuantity,
            lineAmountFen: 2400 * perPackQuantity,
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
      },
    },
  });

  const buildCateringPricing = () => ({
    originalAmountFen: 25600,
    discountAmountFen: 8000,
    paidAmountFen: 17600,
    pointsDeductFen: 0,
    pointsUsed: 0,
    memberAmountFen: 17600,
    afterDiscountAmountFen: 17600,
    reduceFen: 0,
    reduceRules: [],
    promotionDiscountFen: 8000,
    promotionType: 'discount',
    promotionTag: '餐饮折扣',
    discountRate: 80,
    memberDiscountRate: null,
    memberWins: false,
  });

  it('餐饮套餐：按购买份数展开超过单行数量上限时拒绝，不进入算价', async () => {
    contextService.resolveContext.mockResolvedValue(buildCateringContext(20));
    quotaService.assertAvailableForOrder.mockResolvedValue(undefined);

    await expect(
      service.prepare(currentContext, {
        ...dto,
        quantity: 50,
        paymentMethod: 'balance',
      } as unknown as CreateClubVoucherOrderDto),
    ).rejects.toThrow('单个菜品数量超过 999 上限');
    expect(contextService.resolvePricing).not.toHaveBeenCalled();
  });

  it('餐饮套餐：冻结定价依据快照，人数默认取套餐快照人数', async () => {
    const pricing = buildCateringPricing();
    contextService.resolveContext.mockResolvedValue(buildCateringContext(2));
    quotaService.assertAvailableForOrder.mockResolvedValue(undefined);
    contextService.resolvePricing.mockResolvedValue(pricing);
    const quoteVersion = buildVoucherOrderQuoteVersion({
      storeId: 11,
      productId: 21,
      productPrice: 8800,
      packageVersionId: 5,
      packageVersion: 2,
      quantity: 2,
      personCount: 2,
      usePoints: false,
      pricing,
    });

    const plan = await service.prepare(currentContext, {
      ...dto,
      quantity: 2,
      paymentMethod: 'balance',
      quoteVersion,
    } as unknown as CreateClubVoucherOrderDto);

    expect(plan.draft.personCount).toBe(2);
    expect(plan.draft.pricingBasisSnapshot).toMatchObject({
      usage: 'scan_ordering',
      packageVersionId: 5,
      packageVersion: 2,
      packageOriginalAmountFen: 12800,
      validDaysSnapshot: 7,
      priceFen: 8800,
      originalPriceFen: 12800,
      paidAmountFen: 17600,
      quantity: 2,
      personCount: 2,
    });
  });

  it('餐饮套餐库存不足（售罄）时拒绝购买', async () => {
    const context = buildCateringContext(1);
    context.product.stock = 0;
    contextService.resolveContext.mockResolvedValue(context);
    quotaService.assertAvailableForOrder.mockResolvedValue(undefined);
    contextService.resolvePricing.mockResolvedValue(buildCateringPricing());

    await expect(
      service.prepare(currentContext, {
        ...dto,
        quantity: 1,
        paymentMethod: 'balance',
      } as unknown as CreateClubVoucherOrderDto),
    ).rejects.toThrow('商品库存不足');
  });

  const buildSpaceContext = () => ({
    store: { id: 11, name: '测试门店' },
    customer: { id: 3, balance: 100_000 },
    clubUserId: 7,
    phone: '13800000000',
    product: {
      id: 21,
      name: '欢聚套餐',
      categoryName: '套餐',
      price: 39800,
      originalPrice: 50000,
      costPrice: null,
      image: null,
      stock: 10,
      personCount: 4,
      validDays: 30,
      usage: 'space' as const,
      packageVersion: 2,
      packageVersionId: 9,
      packageKind: 'space_fixed' as const,
      packageSnapshot: null,
      spacePackageSnapshot: {
        versionId: 9,
        version: 2,
        usage: 'space' as const,
        packageName: '欢聚套餐',
        rightsDescription: null,
        personCount: 4,
        validDays: 30,
        originalAmountFen: 50000,
        spacePolicy: 'waived' as const,
        includedMinutes: null,
        hourlyRateFen: null,
        referenceSpacePriceFen: 10000,
        usageNotes: '整券一次核销',
        applicableSpaceTypes: [
          { spaceTypeId: 3, spaceTypeNameSnapshot: '小包' },
        ],
        lines: [
          {
            kind: 'goods' as const,
            productId: 12,
            productName: '嘉士伯',
            unit: '瓶',
            categoryName: '啤酒',
            imageUrl: null,
            quantityPerPack: 20,
            unitPriceFen: 1200,
            unitCostFen: 600,
            serviceMinutes: null,
            commissionServiceId: null,
            commissionServiceName: null,
            lineAmountFen: 24000,
            sortOrder: 0,
          },
        ],
      },
    },
  });

  it('空间套餐：先做限购/可履约校验，冻结空间规则、成本与定价依据快照', async () => {
    const pricing = buildCateringPricing();
    contextService.resolveContext.mockResolvedValue(buildSpaceContext());
    quotaService.assertAvailableForOrder.mockResolvedValue(undefined);
    contextService.resolvePricing.mockResolvedValue(pricing);
    const quoteVersion = buildVoucherOrderQuoteVersion({
      storeId: 11,
      productId: 21,
      productPrice: 39800,
      packageVersionId: 9,
      packageVersion: 2,
      quantity: 1,
      personCount: 4,
      usePoints: false,
      pricing,
    });

    const plan = await service.prepare(currentContext, {
      ...dto,
      quantity: 1,
      paymentMethod: 'balance',
      quoteVersion,
    } as unknown as CreateClubVoucherOrderDto);

    expect(contextService.assertSpacePackageOrderable).toHaveBeenCalledWith(
      expect.objectContaining({
        product: expect.objectContaining({ packageKind: 'space_fixed' }),
      }),
      1,
    );
    expect(plan.draft.personCount).toBe(4);
    expect(plan.draft.pricingBasisSnapshot).toMatchObject({
      usage: 'space',
      packageVersionId: 9,
      packageVersion: 2,
      packageOriginalAmountFen: 50000,
      spacePolicy: 'waived',
      spaceIncludedMinutes: null,
      spaceHourlyRateFen: null,
      spaceReferencePriceFen: 10000,
      spacePackageCostFen: 12000,
      validDaysSnapshot: 30,
      priceFen: 39800,
      personCount: 4,
      quantity: 1,
    });
  });

  it('空间套餐：限购校验失败时不进入算价', async () => {
    contextService.resolveContext.mockResolvedValue(buildSpaceContext());
    quotaService.assertAvailableForOrder.mockResolvedValue(undefined);
    contextService.assertSpacePackageOrderable.mockRejectedValue(
      new Error('该空间套餐每单限购 1 份，整券一次核销'),
    );

    await expect(
      service.prepare(currentContext, {
        ...dto,
        quantity: 2,
        paymentMethod: 'balance',
      } as unknown as CreateClubVoucherOrderDto),
    ).rejects.toThrow('该空间套餐每单限购 1 份，整券一次核销');
    expect(contextService.resolvePricing).not.toHaveBeenCalled();
  });

  it('报价凭证缺失或与实时算价不一致时拒绝，不进入预下单/落库', async () => {
    stubDraft({
      quoteVersion: 'v1:current',
      paymentMethod: 'balance',
      pricing: {
        paidAmountFen: 8800,
      } as VoucherOrderDraftPreparation['pricing'],
    } as Partial<VoucherOrderDraftPreparation>);

    await expect(
      service.prepare(currentContext, {
        ...dto,
        quoteVersion: 'v1:stale',
        paymentMethod: 'balance',
      } as unknown as CreateClubVoucherOrderDto),
    ).rejects.toThrow('商品价格或套餐已变化');
    expect(jsapiService.createJsapiPaymentParams).not.toHaveBeenCalled();

    await expect(
      service.prepare(currentContext, {
        ...dto,
        quoteVersion: 'v1:current',
        paymentMethod: 'balance',
      } as unknown as CreateClubVoucherOrderDto),
    ).resolves.toBeDefined();
  });

  it('普通券旧客户端未回传报价凭证时兼容放行；套餐券仍需强制回传', async () => {
    stubDraft({
      quoteVersion: 'v1:current',
      quoteVersionRequired: false,
      paymentMethod: 'balance',
      pricing: {
        paidAmountFen: 8800,
      } as VoucherOrderDraftPreparation['pricing'],
    } as Partial<VoucherOrderDraftPreparation>);

    await expect(
      service.prepare(currentContext, {
        ...dto,
        paymentMethod: 'balance',
      } as unknown as CreateClubVoucherOrderDto),
    ).resolves.toBeDefined();

    stubDraft({
      quoteVersion: 'v1:current',
      quoteVersionRequired: true,
      paymentMethod: 'balance',
      pricing: {
        paidAmountFen: 8800,
      } as VoucherOrderDraftPreparation['pricing'],
    } as Partial<VoucherOrderDraftPreparation>);

    await expect(
      service.prepare(currentContext, {
        ...dto,
        paymentMethod: 'balance',
      } as unknown as CreateClubVoucherOrderDto),
    ).rejects.toThrow('商品价格或套餐已变化');
  });
});
