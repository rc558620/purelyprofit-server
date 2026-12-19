// 录入订单定价回归：平台结算券面抵扣封顶不找零，优惠 = min(券面, 合计)，应付 = 合计 - 优惠
import type { PrismaService } from '../../../../prisma/prisma.service';
import { ManualEntryPricingService } from './manual-entry-pricing.service';
import type { ManualEntryPricedItem } from './manual-entry-pricing.service';

const buildItems = (lineTotalCents: number): ManualEntryPricedItem[] => [
  {
    menuProductId: 1,
    productName: '测试商品',
    categoryId: 1,
    categoryName: '测试分类',
    inventoryProductId: null,
    specOptionIds: [],
    specNames: [],
    displayName: '测试商品',
    basePriceCents: lineTotalCents,
    unitPriceCents: lineTotalCents,
    quantity: 1,
    lineTotalCents,
  },
];

describe('ManualEntryPricingService.calculateAmounts', () => {
  const service = new ManualEntryPricingService({} as PrismaService);

  it('券面小于商品合计：优惠为券面，应付为差额', () => {
    expect(service.calculateAmounts(buildItems(10000), 'platform', 66)).toEqual(
      {
        itemsTotalCents: 10000,
        discountCents: 6600,
        payableCents: 3400,
      },
    );
  });

  it('券面大于商品合计：优惠封顶为商品合计，应付为 0（不找零）', () => {
    expect(service.calculateAmounts(buildItems(3400), 'platform', 66)).toEqual({
      itemsTotalCents: 3400,
      discountCents: 3400,
      payableCents: 0,
    });
  });

  it('未录入券面：优惠为 0，应付为商品合计', () => {
    expect(
      service.calculateAmounts(buildItems(3400), 'platform', undefined),
    ).toEqual({
      itemsTotalCents: 3400,
      discountCents: 0,
      payableCents: 3400,
    });
  });

  it('非平台结算忽略券面金额', () => {
    expect(service.calculateAmounts(buildItems(3400), 'cash', 66)).toEqual({
      itemsTotalCents: 3400,
      discountCents: 0,
      payableCents: 3400,
    });
  });
});
