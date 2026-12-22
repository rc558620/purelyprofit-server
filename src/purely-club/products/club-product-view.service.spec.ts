import { ClubProductViewService } from './club-product-view.service';
import type {
  ClubProductPricingContext,
  ClubProductRecord,
} from './club-products.types';

describe('ClubProductViewService', () => {
  let service: ClubProductViewService;

  beforeEach(() => {
    service = new ClubProductViewService();
  });

  it('toClubProduct 无任何折扣时以原价展示', () => {
    const product = createProduct({
      id: 18,
      price: 49900,
      originalPrice: 68800,
      description: '激活细胞，提亮肤色，7 天肉眼可见变化',
      durationMinutes: 100,
      personCount: 2,
    });
    const pricingContext = emptyPricingContext();

    expect(
      service.toClubProduct(product, new Set([18]), pricingContext),
    ).toEqual({
      id: '18',
      name: '经典养护套餐',
      categoryId: '3',
      categoryName: '面部护理',
      description: '激活细胞，提亮肤色，7 天肉眼可见变化',
      coverImage: '',
      originalPrice: 688,
      memberPrice: 499,
      finalPrice: 499,
      levelOverridden: false,
      type: 'package',
      tags: ['热销', '面部护理', '多人适用'],
      packageKind: 'none',
      isHot: true,
      showGroupBuyTag: true,
      isActive: true,
      stock: 30,
      durationMinutes: 100,
      personCount: 2,
      validityDesc: '单次服务约 100 分钟 · 适用 2 人',
      totalSavingAmount: 189,
      createdAt: new Date('2026-06-01T00:00:00.000Z').getTime(),
      updatedAt: new Date('2026-06-01T00:00:00.000Z').getTime(),
    });
  });

  it('toClubProduct 会员 8 折时以折后价展示', () => {
    const product = createProduct({
      id: 18,
      price: 49900,
      originalPrice: 68800,
    });
    const pricingContext: ClubProductPricingContext = {
      memberDiscountRate: 0.8,
      isFirstOrderBuyer: false,
      firstOrderPromotions: [],
      discountPromotions: [],
      reducePromotions: [],
    };

    const result = service.toClubProduct(
      product,
      new Set([18]),
      pricingContext,
    );
    // 竞争模型：无活动折扣时，会员等级折扣生效 → finalPrice = 499 × 0.8 = 399.2
    expect(result.memberPrice).toBe(499);
    expect(result.finalPrice).toBe(399.2);
    expect(result).not.toHaveProperty('promotionId');
  });

  it('toClubProduct 会组装首单优惠、标签与详情', () => {
    const product = createProduct({
      id: 18,
      price: 49900,
      originalPrice: 68800,
      description: '激活细胞，提亮肤色，7 天肉眼可见变化',
      durationMinutes: 100,
      personCount: 2,
    });
    const pricingContext: ClubProductPricingContext = {
      memberDiscountRate: null,
      isFirstOrderBuyer: true,
      firstOrderPromotions: [{ id: 9, discountRate: 75, tag: '首单 7.5 折' }],
      discountPromotions: [],
      reducePromotions: [],
    };

    expect(
      service.toClubProduct(product, new Set([18]), pricingContext),
    ).toEqual({
      id: '18',
      name: '经典养护套餐',
      categoryId: '3',
      categoryName: '面部护理',
      description: '激活细胞，提亮肤色，7 天肉眼可见变化',
      coverImage: '',
      originalPrice: 688,
      memberPrice: 499,
      finalPrice: 374.25,
      levelOverridden: false,
      promotionId: '9',
      promotionType: 'first_order_discount',
      discountRate: 75,
      promotionTag: '首单 7.5 折',
      appliedPromotions: [
        {
          id: '9',
          type: 'first_order_discount',
          tag: '首单 7.5 折',
          discountRate: 75,
          savingAmount: 124.75,
        },
      ],
      type: 'package',
      tags: ['热销', '面部护理', '多人适用'],
      packageKind: 'none',
      isHot: true,
      showGroupBuyTag: true,
      isActive: true,
      stock: 30,
      durationMinutes: 100,
      personCount: 2,
      validityDesc: '单次服务约 100 分钟 · 适用 2 人',
      totalSavingAmount: 313.75,
      createdAt: new Date('2026-06-01T00:00:00.000Z').getTime(),
      updatedAt: new Date('2026-06-01T00:00:00.000Z').getTime(),
    });
  });

  it('toClubProduct 活动折扣(7折)竞争胜出时按活动价展示', () => {
    const product = createProduct({
      id: 18,
      price: 49900,
      originalPrice: 68800,
    });
    const pricingContext: ClubProductPricingContext = {
      memberDiscountRate: 0.8,
      isFirstOrderBuyer: false,
      firstOrderPromotions: [],
      discountPromotions: [{ id: 99, discountRate: 70, tag: '限时 7 折' }],
      reducePromotions: [],
    };

    const result = service.toClubProduct(
      product,
      new Set([18]),
      pricingContext,
    );
    // memberPrice = product.price（展示基准，不施加会员折扣）: 499
    expect(result.memberPrice).toBe(499);
    // 竞争模型：活动 7 折 → 49900 * 0.7 = 34930 -> 349.3
    expect(result.memberPrice).toBe(499);
    expect(result.finalPrice).toBe(349.3);
    expect(result.promotionId).toBe('99');
    expect(result.promotionType).toBe('discount');
    expect(result.discountRate).toBe(70);
  });

  it('toClubProduct 活动折扣(8.5折)被会员折扣(8折)覆盖时按会员折后价展示', () => {
    const product = createProduct({
      id: 18,
      price: 49900,
      originalPrice: 68800,
    });
    const pricingContext: ClubProductPricingContext = {
      memberDiscountRate: 0.8,
      isFirstOrderBuyer: false,
      firstOrderPromotions: [],
      discountPromotions: [{ id: 100, discountRate: 85, tag: '限时 8.5 折' }],
      reducePromotions: [],
    };

    const result = service.toClubProduct(
      product,
      new Set([18]),
      pricingContext,
    );
    // memberPrice = product.price（展示基准，不施加会员折扣）: 499
    expect(result.memberPrice).toBe(499);
    // 竞争模型：会员 8 折（399.2）优于活动 8.5 折（424.15）→ 会员胜出
    expect(result.finalPrice).toBe(399.2);
    expect(result.promotionId).toBe('100');
    expect(result.levelOverridden).toBe(false);
  });

  it('toClubProduct 非首单买家时忽略首单折扣，活动折扣(8折)竞争胜出', () => {
    const product = createProduct({
      id: 18,
      price: 49900,
      originalPrice: 68800,
    });
    const pricingContext: ClubProductPricingContext = {
      memberDiscountRate: 0.87,
      isFirstOrderBuyer: false,
      // 即使 firstOrderPromotions 意外包含首单活动，也应当被拦截
      firstOrderPromotions: [{ id: 9, discountRate: 75, tag: '首单 7.5 折' }],
      discountPromotions: [{ id: 10, discountRate: 80, tag: '全场 8 折' }],
      reducePromotions: [],
    };

    const result = service.toClubProduct(
      product,
      new Set([18]),
      pricingContext,
    );
    // 会员价 = product.price（展示基准，不施加会员折扣）: 499
    expect(result.memberPrice).toBe(499);
    // 竞争模型：活动 8 折 → 49900 * 0.8 = 39920 -> 399.2
    expect(result.memberPrice).toBe(499);
    expect(result.finalPrice).toBe(399.2);
    expect(result.promotionId).toBe('10');
    expect(result.promotionType).toBe('discount');
    expect(result.discountRate).toBe(80);
    // 首单折扣不应出现在 appliedPromotions 中
    expect(result.appliedPromotions ?? []).not.toContainEqual(
      expect.objectContaining({ type: 'first_order_discount' }),
    );
  });

  it('toClubProduct 首单买家时首单折扣(7.5折)竞争胜出，优于活动折扣(8折)', () => {
    const product = createProduct({
      id: 18,
      price: 49900,
      originalPrice: 68800,
    });
    const pricingContext: ClubProductPricingContext = {
      memberDiscountRate: 0.87,
      isFirstOrderBuyer: true,
      firstOrderPromotions: [{ id: 9, discountRate: 75, tag: '首单 7.5 折' }],
      discountPromotions: [{ id: 10, discountRate: 80, tag: '全场 8 折' }],
      reducePromotions: [],
    };

    const result = service.toClubProduct(
      product,
      new Set([18]),
      pricingContext,
    );
    // 竞争模型：首单 7.5 折 → 49900 * 0.75 = 37425 -> 374.25
    expect(result.finalPrice).toBe(374.25);
    expect(result.promotionId).toBe('9');
    expect(result.promotionType).toBe('first_order_discount');
    expect(result.discountRate).toBe(75);
  });

  it('toClubProduct 在缺少可展示信息时返回默认描述', () => {
    const product = createProduct({
      id: 21,
      originalPrice: null,
      image: '   ',
      description: '   ',
      stock: 0,
      durationMinutes: null,
      personCount: null,
      category: null,
    });

    expect(
      service.toClubProduct(product, new Set<number>(), emptyPricingContext()),
    ).toEqual({
      id: '21',
      name: '经典养护套餐',
      categoryId: '3',
      categoryName: undefined,
      description: '暂无服务说明',
      coverImage: '',
      originalPrice: 199,
      memberPrice: 199,
      finalPrice: 199,
      levelOverridden: false,
      type: 'product',
      tags: [],
      packageKind: 'none',
      isHot: false,
      showGroupBuyTag: true,
      isActive: true,
      stock: 0,
      createdAt: new Date('2026-06-01T00:00:00.000Z').getTime(),
      updatedAt: new Date('2026-06-01T00:00:00.000Z').getTime(),
    });
  });

  it('toClubProduct 透传商家「限时团购标签」开关关闭结果', () => {
    const product = createProduct({ type: 'voucher', showGroupBuyTag: false });

    const result = service.toClubProduct(
      product,
      new Set<number>(),
      emptyPricingContext(),
    );

    expect(result.showGroupBuyTag).toBe(false);
    expect(result.type).toBe('voucher');
  });

  it('toClubProduct 餐饮固定套餐返回 usage/validDays 与套餐明细快照（金额元）', () => {
    const product = createProduct({
      id: 41,
      name: '双人套餐',
      price: 8800,
      originalPrice: 12800,
      type: 'voucher',
      usage: 'scan_ordering',
      validDays: 7,
      packageVersion: 1,
      packageVersions: [
        {
          id: 1,
          version: 1,
          usage: 'scan_ordering',
          packageName: '双人套餐',
          rightsDescription: '到店出示券码由店员核销',
          personCount: 2,
          validDays: 7,
          originalAmountFen: 12800,
          items: [
            {
              menuProductId: 12,
              menuProductNameSnapshot: '招牌牛肉面',
              imageUrlSnapshot: 'https://cdn.example.com/beef-noodles.jpg',
              categoryNameSnapshot: '主食',
              quantity: 2,
              basePriceFen: 2200,
              specExtraAmountFen: 200,
              unitPriceFen: 2400,
              lineAmountFen: 4800,
              sortOrder: 0,
              specs: [
                {
                  specOptionId: 11,
                  specGroupNameSnapshot: '份量',
                  specOptionNameSnapshot: '大份',
                  extraPriceFen: 200,
                  sortOrder: 0,
                },
              ],
            },
          ],
        },
      ],
    });

    const result = service.toClubProduct(
      product,
      new Set([41]),
      emptyPricingContext(),
    );

    expect(result).toMatchObject({
      id: '41',
      type: 'voucher',
      usage: 'scan_ordering',
      packageKind: 'catering_fixed',
      validDays: 7,
      packageVersion: 1,
      packageName: '双人套餐',
      rightsDescription: '到店出示券码由店员核销',
      packageOriginalAmount: 128,
      packageItems: [
        {
          menuProductId: '12',
          menuProductName: '招牌牛肉面',
          imageUrl: 'https://cdn.example.com/beef-noodles.jpg',
          categoryName: '主食',
          specOptionIds: ['11'],
          specNames: ['大份'],
          specs: [
            {
              specOptionId: '11',
              name: '大份',
              groupName: '份量',
              extraPrice: 2,
              sortOrder: 0,
            },
          ],
          quantity: 2,
          unitPrice: 24,
          lineAmount: 48,
          sortOrder: 0,
        },
      ],
    });
  });

  const buildSpacePackageProduct = (
    overrides?: Partial<ClubProductRecord>,
  ): ClubProductRecord =>
    createProduct({
      id: 51,
      name: '欢聚套餐',
      price: 39800,
      originalPrice: 50000,
      type: 'voucher',
      usage: 'space',
      validDays: 7,
      packageVersion: 2,
      packageVersions: [
        {
          id: 9,
          version: 2,
          usage: 'space',
          packageName: '欢聚套餐',
          rightsDescription: '仅限小包/中包',
          personCount: 4,
          validDays: 30,
          originalAmountFen: 40000,
          items: [],
          spacePolicy: 'waived',
          spaceIncludedMinutes: null,
          spaceHourlyRateFen: null,
          spaceReferencePriceFen: 10000,
          spaceUsageNotes: '整券一次核销',
          spaceLines: [
            {
              kind: 'goods',
              productId: 12,
              productNameSnapshot: '嘉士伯',
              unitSnapshot: '瓶',
              categoryNameSnapshot: '啤酒',
              imageUrlSnapshot: `https://cdn.example.com/beer.jpg`,
              quantityPerPack: 20,
              unitPriceFen: 1200,
              serviceMinutes: null,
              lineAmountFen: 24000,
              sortOrder: 0,
            },
            {
              kind: 'service',
              productId: null,
              productNameSnapshot: '推拿',
              unitSnapshot: '次',
              categoryNameSnapshot: null,
              imageUrlSnapshot: null,
              quantityPerPack: 1,
              unitPriceFen: 6000,
              serviceMinutes: 40,
              lineAmountFen: 6000,
              sortOrder: 1,
            },
          ],
          spaceTypes: [
            { spaceTypeId: 3, spaceTypeNameSnapshot: '小包', sortOrder: 0 },
          ],
        },
      ],
      ...overrides,
    });

  it('toClubProduct 空间套餐返回 packageKind 与空间套餐规则/明细/限购快照', () => {
    const result = service.toClubProduct(
      buildSpacePackageProduct(),
      new Set([51]),
      emptyPricingContext(),
    );

    expect(result).toMatchObject({
      id: '51',
      type: 'voucher',
      usage: 'space',
      packageKind: 'space_fixed',
      // 顶层返回模板版本号（不是版本行 ID 9，也不是报价 quoteVersion）
      packageVersion: 2,
      // 有效期/人数以套餐版本快照为准
      validDays: 30,
      spacePackage: {
        spacePolicy: 'waived',
        spacePolicyLabel: '本次免空间费',
        feeDescription: '本次开台至结账免空间费',
        referenceSpacePriceFen: 10000,
        usageNotes: '整券一次核销',
        applicableSpaceTypes: [{ spaceTypeId: '3', name: '小包' }],
        originalAmountFen: 40000,
        maxPurchaseQuantity: 1,
        singleUseDescription: '整券一次使用，开台时核销绑定，不可拆分',
        lines: [
          {
            kind: 'goods',
            productId: '12',
            productName: '嘉士伯',
            unit: '瓶',
            categoryName: '啤酒',
            imageUrl: 'https://cdn.example.com/beer.jpg',
            quantityPerPack: 20,
            unitPriceFen: 1200,
            lineAmountFen: 24000,
            sortOrder: 0,
          },
          {
            kind: 'service',
            productName: '推拿',
            unit: '次',
            quantityPerPack: 1,
            unitPriceFen: 6000,
            serviceMinutes: 40,
            lineAmountFen: 6000,
            sortOrder: 1,
          },
        ],
      },
    });
    expect(result).not.toHaveProperty('packageItems');
    expect(result.spacePackage).not.toHaveProperty('includedMinutes');
    expect(result.spacePackage).not.toHaveProperty('hourlyRateFen');
  });

  it('toClubProduct 空间套餐版本快照缺失时报错，不静默退化为普通券', () => {
    const product = buildSpacePackageProduct({
      packageVersions: [],
    });

    expect(() =>
      service.toClubProduct(product, new Set([51]), emptyPricingContext()),
    ).toThrow('团购套餐内容暂不可售，请稍后重试');
  });

  it('toClubProduct 普通空间券（无套餐版本）保持 packageKind=none', () => {
    const product = createProduct({
      id: 52,
      type: 'voucher',
      usage: 'space',
      packageVersion: 0,
    });

    const result = service.toClubProduct(
      product,
      new Set([52]),
      emptyPricingContext(),
    );

    expect(result.packageKind).toBe('none');
    expect(result).not.toHaveProperty('spacePackage');
    expect(result).not.toHaveProperty('packageItems');
  });
});

function emptyPricingContext(): ClubProductPricingContext {
  return {
    memberDiscountRate: null,
    isFirstOrderBuyer: false,
    firstOrderPromotions: [],
    discountPromotions: [],
    reducePromotions: [],
  };
}

function createProduct(
  overrides?: Partial<ClubProductRecord>,
): ClubProductRecord {
  return {
    id: 1,
    categoryId: 3,
    name: '经典养护套餐',
    price: 19900,
    originalPrice: 28800,
    image: null,
    descriptionTitle: null,
    description: '深层清洁 + 补水保湿，恢复肌肤光泽活力',
    stock: 30,
    durationMinutes: 60,
    personCount: 1,
    validDays: null,
    type: 'service',
    showGroupBuyTag: true,
    isActive: true,
    createdAt: new Date('2026-06-01T00:00:00.000Z'),
    updatedAt: new Date('2026-06-01T00:00:00.000Z'),
    category: { name: '面部护理' },
    ...overrides,
  };
}
