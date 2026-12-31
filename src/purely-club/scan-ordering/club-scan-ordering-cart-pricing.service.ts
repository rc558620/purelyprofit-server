import { ConflictException, Injectable } from '@nestjs/common';
import {
  CLUB_SCAN_ORDERING_ERROR_CODE,
  clubScanOrderingError,
} from './club-scan-ordering.errors';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { Money } from '../../shared/money.utils';
import { ScanOrderingPromotionAdapter } from './scan-ordering-promotion.adapter';
import { ScanOrderingPricingVersionService } from './scan-ordering-pricing-version.service';
import type { PricingVersionSnapshot } from './scan-ordering-pricing-version.service';
import type {
  PromotionAdapterInput,
  PromotionAdapterResult,
  PromotionCustomerLookup,
} from './scan-ordering-promotion.adapter';
import {
  CART_PRICING_CART_ITEM_SELECT,
  CART_PRICING_PRODUCT_SELECT,
  allocateLineDiscounts,
  buildPreviewBreakdownItems,
  computeCartVersion,
  priceLineItem,
  requireSellableProduct,
  resolveCartItemSpecs,
} from './club-scan-ordering-cart-pricing.utils';
import type {
  OrderAmountBreakdown,
  PricedCartItem,
  PreviewResult,
  ScanOrderingOrderItemCreateData,
} from './club-scan-ordering-order.types';
import type { PreviewClubScanOrderDto } from './dto/club-scan-ordering.dto';
import { applySpecReservationUpdates } from './club-scan-ordering-spec-stock.helper';
import type { SpecReservationUpdate } from './club-scan-ordering-spec-stock.helper';

/** 促销解析入参（扫码点餐预览 / 下单共用）。 */
export interface ScanOrderingPromotionInput {
  storeId: number;
  clubUserId: number;
  pricedItems: PricedCartItem[];
  usePoints: boolean;
  /**
   * 顾客档案定位口径：预览传 `existing`（只读），下单 / 落账传 `ensure`
   * （允许建档）。缺省按 `ensure` 处理，避免调用方漏传导致下单不建档。
   */
  customerLookup?: PromotionCustomerLookup;
}

/** C 端扫码点餐购物车定价与金额计算服务。 */
@Injectable()
export class ClubScanOrderingCartPricingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly promotionAdapter: ScanOrderingPromotionAdapter,
    private readonly pricingVersionService: ScanOrderingPricingVersionService,
  ) {}

  async priceCart(
    sessionId: number,
    storeId: number,
  ): Promise<PricedCartItem[]> {
    return (await this.loadPricedCart(sessionId, storeId)).items;
  }

  /**
   * 一次取数同时产出定价结果与定价版本。
   *
   * priceCart 与 computePricingVersion 原本各自重查一遍购物车行 + 商品
   * （含规格组/规格项），这里复用同一份快照，preview / create 各少 2 次查询。
   * hash 输入维度保持不变：商品只按 deletedAt 过滤、规格组只按 isActive 过滤、
   * 规格项**不按 isActive 过滤**（与 ScanOrderingPricingVersionService 同口径），
   * 行序按 id 升序（cartItems 在 hash 输入里不排序，行序必须稳定）。
   */
  async priceCartWithPricingVersion(
    sessionId: number,
    storeId: number,
  ): Promise<{ items: PricedCartItem[]; pricingVersion: string }> {
    const { items, snapshot } = await this.loadPricedCart(sessionId, storeId);
    const pricingVersion =
      await this.pricingVersionService.computePricingVersion(
        sessionId,
        snapshot,
        storeId,
      );
    return { items, pricingVersion };
  }

  private async loadPricedCart(
    sessionId: number,
    storeId: number,
  ): Promise<{
    items: PricedCartItem[];
    snapshot: PricingVersionSnapshot;
  }> {
    const cartItems = await this.prisma.scanOrderingCartItem.findMany({
      where: { sessionId, status: 'active', deletedAt: null },
      // 白名单取列：预览只需行版本 / 数量 / 选中规格选项，
      // 不把整行快照文案（商品名、图片、类目等冗余列）拉回 Node。
      select: CART_PRICING_CART_ITEM_SELECT,
      // 与定价版本计算同口径：hash 输入里的 cartItems 不做排序，行序必须稳定
      orderBy: { id: 'asc' },
    });
    if (cartItems.length === 0)
      throw new ConflictException(
        clubScanOrderingError(
          CLUB_SCAN_ORDERING_ERROR_CODE.RULE_CART_EMPTY,
          '购物车为空',
        ),
      );
    const products = await this.prisma.scanOrderingMenuProduct.findMany({
      where: {
        id: { in: cartItems.map((item) => item.menuProductId) },
        storeId,
        deletedAt: null,
      },
      // 白名单取列：定价 / 售罄校验 / hash 只消费所选字段，
      // 分类不拉整行、规格项不拉描述与图片等展示列（口径见常量注释）。
      select: CART_PRICING_PRODUCT_SELECT,
    });
    // 同一商品的不同规格会形成多条购物车行，但菜单商品查询按 ID 去重。
    // 必须与去重后的商品 ID 数量比较，不能与购物车行数比较。
    const cartProductIds = new Set(cartItems.map((item) => item.menuProductId));
    if (products.length !== cartProductIds.size) {
      const foundProductIds = new Set(products.map((product) => product.id));
      const missingProductIds = [...cartProductIds]
        .filter((productId) => !foundProductIds.has(productId))
        .join(',');
      throw new ConflictException(
        clubScanOrderingError(
          CLUB_SCAN_ORDERING_ERROR_CODE.RULE_CART_PRODUCT_REMOVED,
          `购物车中存在已删除商品（菜单商品 ID：${missingProductIds}）`,
        ),
      );
    }
    const items = cartItems.map((cartItem) => {
      const product = requireSellableProduct(
        products.find((item) => item.id === cartItem.menuProductId),
        cartItem.quantity,
      );
      const specs = resolveCartItemSpecs(
        product.specGroups,
        cartItem.specs.map((spec) => spec.specOptionId),
      );
      const { unitPriceAmount, lineTotalAmount } = priceLineItem(
        product.basePrice,
        specs,
        cartItem.quantity,
      );
      return {
        cartItemId: cartItem.id,
        productId: product.id,
        inventoryProductId: product.productId,
        productName: product.name,
        productImageUrl: product.product?.image ?? product.imageUrl,
        categoryName: product.category.name,
        quantity: cartItem.quantity,
        specSignature: cartItem.specSignature,
        basePrice: product.basePrice,
        unitPriceAmount,
        lineTotalAmount,
        specs,
      };
    });
    return { items, snapshot: { cartItems, products } };
  }

  async resolvePromotions(
    input: ScanOrderingPromotionInput,
  ): Promise<PromotionAdapterResult> {
    const adapterInput: PromotionAdapterInput = {
      storeId: input.storeId,
      clubUserId: input.clubUserId,
      items: input.pricedItems.map((item) => ({
        productId: item.productId,
        quantity: item.quantity,
        unitPriceAmount: item.unitPriceAmount,
        specOptionIds: item.specs.map((spec) => spec.specOptionId),
      })),
      usePoints: input.usePoints,
      customerLookup: input.customerLookup,
    };
    return this.promotionAdapter.resolvePromotions(adapterInput);
  }

  /**
   * 使用 Money 值对象计算订单金额拆解（未含积分抵扣）。
   *
   * 所有金额均以"分"为内部单位：
   * - itemOriginalAmount = Σ(basePrice × quantity)（菜单基准价小计）
   * - specificationExtraAmount = lineTotalAmount − itemOriginalAmount = Σ(specExtraPrice × quantity)
   * - productDiscountAmount = 营销适配器返回的商品级优惠（含实际胜出的等级折扣与活动折扣）
   * - orderDiscountAmount = 营销适配器返回的订单级优惠（满减合计）
   * - serviceFeeAmount = 0（当前无服务费）
   * - taxAmount = 0（当前无税费）
   * - payableAmount（本结构内）= itemOriginal + specExtra − productDiscount − orderDiscount + serviceFee + tax
   *
   * ⚠️ 同名不同口径提醒：本结构（及 preview 响应）的 payableAmount 是「积分抵扣前」应付；
   * 落库到 scan_orders.payableAmount 时（createScanOrderRow）写入的是积分抵扣后的
   * promotion.afterPointsPayableAmount（afterPointsPayableAmount = 本值 − pointsDeductAmount）。
   */
  calculateAmounts(
    items: PricedCartItem[],
    promotion: PromotionAdapterResult,
  ): OrderAmountBreakdown {
    let itemOriginalAmount = Money.zero();
    let lineTotalAmount = Money.zero();

    for (const item of items) {
      itemOriginalAmount = itemOriginalAmount.add(
        Money.fromDbCents(item.basePrice).multiply(item.quantity),
      );
      lineTotalAmount = lineTotalAmount.add(
        Money.fromDbCents(item.lineTotalAmount),
      );
    }

    const specificationExtraAmount =
      lineTotalAmount.subtract(itemOriginalAmount);
    const productDiscountAmount = Money.fromDbCents(
      promotion.productDiscountAmount,
    );
    const orderDiscountAmount = Money.fromDbCents(
      promotion.orderDiscountAmount,
    );
    const serviceFeeAmount = Money.zero();
    const taxAmount = Money.zero();

    const payableAmount = itemOriginalAmount
      .add(specificationExtraAmount)
      .subtractClampedToZero(productDiscountAmount)
      .subtractClampedToZero(orderDiscountAmount)
      .add(serviceFeeAmount)
      .add(taxAmount);

    return {
      itemOriginalAmount: itemOriginalAmount.toDbCents(),
      specificationExtraAmount: specificationExtraAmount.toDbCents(),
      productDiscountAmount: productDiscountAmount.toDbCents(),
      orderDiscountAmount: orderDiscountAmount.toDbCents(),
      serviceFeeAmount: serviceFeeAmount.toDbCents(),
      taxAmount: taxAmount.toDbCents(),
      payableAmount: payableAmount.toDbCents(),
    };
  }

  toPreview(
    sessionId: number,
    dto: PreviewClubScanOrderDto,
    items: PricedCartItem[],
    cartVersion: number,
    pricingVersion: string,
    amounts: OrderAmountBreakdown,
    promotion: PromotionAdapterResult,
  ): PreviewResult {
    // 原价（分）= 商品原价 + 规格加价；总优惠由后端计算，前端只读展示
    const originalAmount =
      amounts.itemOriginalAmount + amounts.specificationExtraAmount;
    return {
      sessionId,
      guestCount: dto.guestCount,
      remark: dto.remark ?? null,
      cartVersion,
      pricingVersion,
      ...amounts,
      totalSavingAmount: Math.max(originalAmount - amounts.payableAmount, 0),
      totalSavingWithPoints: Math.max(
        originalAmount - promotion.afterPointsPayableAmount,
        0,
      ),
      pointsDeductAmount: promotion.pointsDeductAmount,
      pointsUsed: promotion.pointsUsed,
      afterPointsPayableAmount: promotion.afterPointsPayableAmount,
      redeemRatioPoints: promotion.redeemRatioPoints,
      availablePoints: promotion.availablePoints,
      breakdownItems: buildPreviewBreakdownItems(amounts, promotion),
      availableCoupons: promotion.availableCoupons,
      appliedPromotions: promotion.appliedPromotions,
      items,
    };
  }

  async reserveFiniteSpecStock(
    tx: Prisma.TransactionClient,
    items: PricedCartItem[],
  ): Promise<void> {
    const quantities = new Map<number, number>();
    for (const item of items) {
      for (const spec of item.specs) {
        quantities.set(
          spec.specOptionId,
          (quantities.get(spec.specOptionId) ?? 0) + item.quantity,
        );
      }
    }
    const specOptionIds = [...quantities.keys()];
    const currentOptions = await tx.scanOrderingSpecOption.findMany({
      where: { id: { in: specOptionIds } },
      select: {
        id: true,
        stockQuantity: true,
        reservedQuantity: true,
        version: true,
      },
    });
    const optionMap = new Map(
      currentOptions.map((option) => [option.id, option]),
    );
    const updates: SpecReservationUpdate[] = [];
    for (const [specOptionId, quantity] of quantities) {
      const current = optionMap.get(specOptionId);
      if (!current)
        throw new ConflictException(
          clubScanOrderingError(
            CLUB_SCAN_ORDERING_ERROR_CODE.RULE_STOCK_INSUFFICIENT,
            '规格库存不足',
          ),
        );
      const availableStock =
        (current.stockQuantity ?? 0) - (current.reservedQuantity ?? 0);
      if (current.stockQuantity !== null && availableStock < quantity) {
        throw new ConflictException(
          clubScanOrderingError(
            CLUB_SCAN_ORDERING_ERROR_CODE.RULE_STOCK_INSUFFICIENT,
            '规格库存不足',
          ),
        );
      }
      updates.push({ id: specOptionId, version: current.version, quantity });
    }

    await applySpecReservationUpdates(tx, updates);
  }

  /** 构建订单项创建数据，优惠分摊见 {@link allocateLineDiscounts}。 */
  buildOrderItemCreateData(
    items: PricedCartItem[],
    productDiscountAmount: number,
    storeId: number,
  ): ScanOrderingOrderItemCreateData[] {
    const discountAmounts = allocateLineDiscounts(items, productDiscountAmount);

    return items.map((item, index) => {
      const discountAmount = discountAmounts[index];
      const payableLineAmount = Money.fromDbCents(
        item.lineTotalAmount,
      ).subtractClampedToZero(Money.fromDbCents(discountAmount));

      return {
        storeId,
        menuProductId: item.productId,
        productNameSnapshot: item.productName,
        productImageUrlSnapshot: item.productImageUrl,
        categoryNameSnapshot: item.categoryName,
        specSignature: item.specSignature,
        quantity: item.quantity,
        basePriceSnapshot: item.basePrice,
        unitPriceAmount: item.unitPriceAmount,
        lineTotalAmount: item.lineTotalAmount,
        discountAmount,
        payableLineAmount: payableLineAmount.toDbCents(),
        sortOrder: index,
        specs: {
          create: item.specs.map((spec) => ({
            specOptionId: spec.specOptionId,
            specOptionNameSnapshot: spec.name,
            extraPriceSnapshot: spec.extraPrice,
          })),
        },
      };
    });
  }

  cartVersion(items: PricedCartItem[]): number {
    return computeCartVersion(items);
  }
}
