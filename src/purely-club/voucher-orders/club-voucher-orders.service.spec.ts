import type { ClubCurrentContext } from '../stores/club-stores.types';
import type { ClubOrderPreviewBreakdownService } from '../orders/club-order-preview-breakdown.service';
import type { ClubVoucherOrderContextService } from './club-voucher-order-context.service';
import type { ClubVoucherOrderPaymentService } from './club-voucher-order-payment.service';
import type { ClubVoucherOrderQueryService } from './club-voucher-order-query.service';
import type { ClubVoucherOrderRefundService } from './club-voucher-order-refund.service';
import type { ClubVoucherOrderVerifyService } from './club-voucher-order-verify.service';
import type { ClubVoucherOrderWechatVerifyService } from './club-voucher-order-wechat-verify.service';
import { ClubVoucherOrdersService } from './club-voucher-orders.service';
import type { PreviewClubVoucherOrderDto } from './dto/club-voucher-order.dto';

describe('ClubVoucherOrdersService 预览校验与建单口径一致', () => {
  const contextService = {
    resolveContext: jest.fn(),
    resolvePricing: jest.fn(),
    assertSpacePackageOrderable: jest.fn(),
  };
  const breakdownService = { build: jest.fn() };
  const currentContext = { user: { id: 7 } } as unknown as ClubCurrentContext;
  const dto = {
    storeId: 11,
    productId: 21,
    quantity: 1,
  } as unknown as PreviewClubVoucherOrderDto;

  const buildCateringContext = (overrides?: {
    stock?: number;
    perPackQuantity?: number;
  }) => ({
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
      stock: overrides?.stock ?? 10,
      personCount: 2,
      validDays: 7,
      usage: 'scan_ordering' as const,
      packageVersion: 2,
      packageVersionId: 5,
      packageKind: 'catering_fixed' as const,
      packageSnapshot: {
        versionId: 5,
        version: 2,
        usage: 'scan_ordering' as const,
        packageName: '双人套餐',
        rightsDescription: null,
        personCount: 2,
        validDays: 7,
        originalAmountFen: 12800,
        items: [
          {
            menuProductId: 12,
            menuProductName: '招牌牛肉面',
            imageUrl: null,
            categoryName: '主食',
            basePriceFen: 2200,
            specExtraAmountFen: 0,
            unitPriceFen: 2200,
            quantity: overrides?.perPackQuantity ?? 1,
            lineAmountFen: 2200 * (overrides?.perPackQuantity ?? 1),
            sortOrder: 0,
            specs: [],
          },
        ],
      },
      spacePackageSnapshot: null,
    },
  });

  let service: ClubVoucherOrdersService;

  beforeEach(() => {
    jest.clearAllMocks();
    contextService.assertSpacePackageOrderable.mockResolvedValue(undefined);
    contextService.resolvePricing.mockResolvedValue({
      originalAmountFen: 12800,
      discountAmountFen: 4000,
      paidAmountFen: 8800,
      pointsDeductFen: 0,
      pointsUsed: 0,
      memberAmountFen: 8800,
      afterDiscountAmountFen: 8800,
      reduceFen: 0,
      reduceRules: [],
      promotionDiscountFen: 4000,
      promotionType: 'discount',
      promotionTag: '折扣',
      discountRate: 80,
      memberDiscountRate: null,
      memberWins: false,
    });
    breakdownService.build.mockReturnValue([]);
    service = new ClubVoucherOrdersService(
      contextService as unknown as ClubVoucherOrderContextService,
      {} as ClubVoucherOrderPaymentService,
      {} as ClubVoucherOrderQueryService,
      {} as ClubVoucherOrderVerifyService,
      {} as ClubVoucherOrderWechatVerifyService,
      {} as ClubVoucherOrderRefundService,
      breakdownService as unknown as ClubOrderPreviewBreakdownService,
    );
  });

  it('库存不足时预览直接拒绝，与建单一致', async () => {
    contextService.resolveContext.mockResolvedValue(
      buildCateringContext({ stock: 0 }),
    );

    await expect(
      service.previewVoucherOrder(currentContext, dto),
    ).rejects.toThrow('商品库存不足');
  });

  it('餐饮套餐按购买份数展开超上限时预览直接拒绝，不进入算价', async () => {
    contextService.resolveContext.mockResolvedValue(
      buildCateringContext({ perPackQuantity: 600 }),
    );

    await expect(
      service.previewVoucherOrder(currentContext, {
        ...dto,
        quantity: 2,
      }),
    ).rejects.toThrow('单个菜品数量超过 999 上限');
    expect(contextService.resolvePricing).not.toHaveBeenCalled();
  });
});
