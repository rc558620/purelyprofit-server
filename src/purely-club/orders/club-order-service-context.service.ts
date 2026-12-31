import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { CLUB_ORDER_ERROR_CODE, clubOrderError } from './club-orders.errors';
import { PrismaService } from '../../prisma/prisma.service';
import type { ClubCurrentContext } from '../stores/club-stores.types';
import type { ClubServicePricingResolution } from './club-order-promotions.service';
import type { ClubServiceOrderMetadata } from './club-order-drafts.types';
import { resolveClubProductCatalogScope } from '../products/club-product-scope';
import type { CreateClubServiceOrderDto } from './dto/club-order.dto';
import {
  CLUB_MEMBER_NOT_FOUND_MESSAGE,
  CLUB_PRODUCT_NOT_FOUND_MESSAGE,
} from './club-orders.constants';

interface ClubOrderStoreSummary {
  id: number;
  name: string;
}

interface ClubOrderCustomerSummary {
  id: number;
}

interface ClubOrderProductSummary {
  id: number;
  name: string;
  price: number;
  originalPrice: number | null;
  /** 成本价（分，下单时快照用于利润统计） */
  costPrice: number | null;
  image: string | null;
  stock: number;
}

export interface ClubCreateServiceOrderContext {
  store: ClubOrderStoreSummary;
  customer: ClubOrderCustomerSummary;
  product: ClubOrderProductSummary;
}

@Injectable()
export class ClubOrderServiceContextService {
  constructor(private readonly prisma: PrismaService) {}

  async resolveCreateServiceOrderContext(
    currentContext: ClubCurrentContext,
    dto: CreateClubServiceOrderDto,
  ): Promise<ClubCreateServiceOrderContext> {
    this.assertSameCurrentStore(currentContext, dto.storeId);

    const catalogScope = resolveClubProductCatalogScope(currentContext.store);
    const [customer, product] = await Promise.all([
      this.findCurrentStoreCustomer(
        currentContext.store.id,
        currentContext.user.id,
        currentContext.user.phone,
      ),
      this.findActiveStoreProduct(
        currentContext.store.id,
        dto.productId,
        catalogScope.usage,
      ),
    ]);

    if (!customer) {
      throw new NotFoundException(
        clubOrderError(
          CLUB_ORDER_ERROR_CODE.RESOURCE_MEMBER_NOT_FOUND,
          CLUB_MEMBER_NOT_FOUND_MESSAGE,
        ),
      );
    }

    if (!product || product.stock <= 0) {
      throw new NotFoundException(
        clubOrderError(
          CLUB_ORDER_ERROR_CODE.RESOURCE_PRODUCT_NOT_FOUND,
          CLUB_PRODUCT_NOT_FOUND_MESSAGE,
        ),
      );
    }

    return {
      store: {
        id: currentContext.store.id,
        name: currentContext.store.name,
      },
      customer,
      product,
    };
  }

  buildDraftMetadata(params: {
    product: ClubOrderProductSummary;
    pricing: ClubServicePricingResolution;
    pointsDeductFen: number;
    pointsUsed: number;
    quantity: number;
    paymentMethod: 'wechat' | 'balance';
  }): ClubServiceOrderMetadata {
    const {
      product,
      pricing,
      pointsDeductFen,
      pointsUsed,
      quantity,
      paymentMethod,
    } = params;
    return {
      productId: product.id,
      productName: product.name,
      paymentMethod,
      originalAmountFen: product.originalPrice ?? product.price,
      costPriceFen: product.costPrice,
      coverImage: product.image?.trim() || null,
      memberBaselineFen: pricing.memberBaselineFen,
      promotionId: pricing.promotionId,
      promotionType: pricing.promotionType,
      discountRate: pricing.discountRate,
      discountAmountFen: pricing.discountAmountFen,
      promotionDiscountAmountFen: pricing.promotionDiscountAmountFen,
      ...(pricing.memberWins ? { memberWins: true } : {}),
      totalReduceFen: pricing.totalReduceFen,
      promotionTag: pricing.promotionTag,
      pointsDeductFen,
      pointsUsed,
      quantity,
    };
  }

  /**
   * 定位**当前登录者本人**在本店的顾客档案（语义与 ClubVoucherOrderContextService.resolveOwnCustomer 一致）：
   *
   * 1. `(storeId, clubUserId)` 权威锚点 —— 不受手机号变化影响；
   * 2. 锚点落空才按手机号认领，且必须限定 `clubUserId: null`（无主档案）——
   *    同门店可能存在两条同号档案，其中一条属于他人，不限定的话
   *    `findFirst` 命中哪条并不确定。
   */
  private async findCurrentStoreCustomer(
    storeId: number,
    clubUserId: number,
    phone: string,
  ): Promise<ClubOrderCustomerSummary | null> {
    const bound = await this.prisma.marketingCustomer.findFirst({
      where: { storeId, clubUserId, deletedAt: null },
      select: { id: true },
    });
    if (bound) {
      return bound;
    }

    return this.prisma.marketingCustomer.findFirst({
      where: { storeId, phone, clubUserId: null, deletedAt: null },
      select: { id: true },
    });
  }

  private async findActiveStoreProduct(
    storeId: number,
    productId: number,
    usage: 'space' | 'scan_ordering',
  ): Promise<ClubOrderProductSummary | null> {
    return this.prisma.marketingProduct.findFirst({
      where: {
        id: productId,
        storeId,
        isActive: true,
        // 服务订单链路只接受当前门店业态下的服务商品；餐饮目录为固定套餐券，直接不可见
        usage,
        type: 'service',
      },
      select: {
        id: true,
        name: true,
        price: true,
        originalPrice: true,
        costPrice: true,
        image: true,
        stock: true,
      },
    });
  }

  private assertSameCurrentStore(
    currentContext: ClubCurrentContext,
    requestedStoreId: number,
  ): void {
    if (currentContext.store.id !== requestedStoreId) {
      throw new BadRequestException(
        clubOrderError(
          CLUB_ORDER_ERROR_CODE.RULE_STORE_CHANGED,
          '当前门店已切换，请刷新页面后重试',
        ),
      );
    }
  }
}
