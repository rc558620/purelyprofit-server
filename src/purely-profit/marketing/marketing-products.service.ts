import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import type { AuthenticatedUser } from '../auth/strategies/jwt.strategy';
import { PrismaService } from '../../prisma/prisma.service';
import { StoreBusinessCapabilityService } from '../stores/store-business-capability.service';
import type {
  CalculateTimingPriceDto,
  CalculateTimingPriceResponseDto,
  MarketingProductDto,
  MarketingProductsResponseDto,
} from './dto/marketing-product.response.dto';
import type {
  CreateMarketingProductDto,
  UpdateMarketingProductDto,
} from './dto/marketing-product.dto';
import type { ListMarketingProductsQueryDto } from './dto/marketing-product-query.dto';
import type { ToggleMarketingProductDto } from './dto/marketing-product-toggle.dto';
import {
  buildMarketingProductWhere,
  resolveMarketingProductOrderBy,
} from './marketing.domain';
import type { VoucherUsageValue } from './marketing.enums';
import { mapProductRow } from './marketing.mapper';
import { MarketingSharedService } from './marketing-shared.service';
import type { MarketingProductRow } from './marketing.types';
import {
  assertOriginalPriceNotLessThanPrice,
  calculateTimingPrice,
  resolveCreatedProductBilling,
  resolveUpdatedProductBilling,
} from './marketing-products.billing';
import { MarketingProductsCateringService } from './marketing-products-catering.service';
import { MarketingProductsSpaceService } from './marketing-products-space.service';
import {
  throwOnProductDeleteError,
  throwOnProductWriteError,
} from './marketing-products.errors';
import {
  MARKETING_PRODUCT_ROW_INCLUDE,
  buildProductCreateData,
  buildProductUpdateData,
  toProductRow,
} from './marketing-products.mapper';
import {
  buildMarketingPaginationMeta,
  resolveMarketingPagination,
} from './marketing.utils';

/**
 * 营销产品：编排层。
 *
 * 餐饮与空间共用同一 API，服务端按门店业态派生 usage 并限制餐饮非套餐字段；
 * 餐饮固定套餐的校验/版本写入收敛在 MarketingProductsCateringService。
 */
@Injectable()
export class MarketingProductsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly marketingSharedService: MarketingSharedService,
    private readonly storeBusinessCapabilityService: StoreBusinessCapabilityService,
    private readonly cateringService: MarketingProductsCateringService,
    private readonly spaceProductsService: MarketingProductsSpaceService,
  ) {}

  async listProducts(
    user: AuthenticatedUser,
    query: ListMarketingProductsQueryDto,
  ): Promise<MarketingProductsResponseDto> {
    const { page, skip, take } = resolveMarketingPagination(
      query.page,
      query.pageSize,
    );
    const resolvedStoreId =
      await this.marketingSharedService.resolveMembershipManagedStoreId(
        user,
        query.storeId,
      );
    if (!resolvedStoreId) {
      return {
        items: [],
        ...buildMarketingPaginationMeta(0, page, take),
      };
    }
    const usage = await this.resolveStoreUsage(resolvedStoreId);
    const where = buildMarketingProductWhere({
      storeId: resolvedStoreId,
      categoryId: query.categoryId ?? undefined,
      usage,
    });
    const [rows, total] = await Promise.all([
      this.prisma.marketingProduct.findMany({
        where,
        include: MARKETING_PRODUCT_ROW_INCLUDE,
        orderBy: resolveMarketingProductOrderBy(query.sortBy),
        take,
        skip,
      }),
      this.prisma.marketingProduct.count({ where }),
    ]);
    return {
      items: rows.map((row) => mapProductRow(toProductRow(row))),
      ...buildMarketingPaginationMeta(total, page, take),
    };
  }

  async createProduct(
    user: AuthenticatedUser,
    storeId: number,
    dto: CreateMarketingProductDto,
  ): Promise<MarketingProductDto> {
    await this.marketingSharedService.ensureMarketingStoreAccess(
      user,
      storeId,
      'marketing:manage',
    );
    await this.ensureCategoryBelongsToStore(storeId, dto.categoryId);
    const usage = await this.resolveStoreUsage(storeId);
    if (usage === 'space') {
      if ((dto.packageItems?.length ?? 0) > 0) {
        throw new BadRequestException('仅餐饮门店可配置固定套餐内容');
      }
      const rawSpacePackage = this.readRawSpacePackage(dto);
      if (rawSpacePackage !== undefined && rawSpacePackage !== null) {
        return this.spaceProductsService.createSpaceProduct(user, storeId, dto);
      }
      return this.createSpaceProduct(storeId, dto);
    }
    return this.cateringService.createCateringProduct(user, storeId, dto);
  }

  async updateProduct(
    user: AuthenticatedUser,
    productId: number,
    dto: UpdateMarketingProductDto,
  ): Promise<MarketingProductDto> {
    const product =
      await this.marketingSharedService.findProductOrThrow(productId);
    await this.marketingSharedService.ensureMarketingStoreAccess(
      user,
      product.storeId,
      'marketing:manage',
    );
    if (dto.categoryId != null) {
      await this.ensureCategoryBelongsToStore(product.storeId, dto.categoryId);
    }
    const usage = await this.resolveStoreUsage(product.storeId);
    this.assertProductUsage(product, usage);
    if (usage === 'space') {
      if ((dto.packageItems?.length ?? 0) > 0) {
        throw new BadRequestException('仅餐饮门店可配置固定套餐内容');
      }
      const rawSpacePackage = this.readRawSpacePackage(dto);
      if (product.packageKind === 'none') {
        if (rawSpacePackage !== undefined && rawSpacePackage !== null) {
          // 普通团购券 → 团购套餐：编排层转交空间套餐服务生成首个套餐版本
          return this.spaceProductsService.updateSpaceProduct(
            user,
            product,
            dto,
          );
        }
        return this.updateSpaceProduct(product, dto);
      }
      return this.spaceProductsService.updateSpaceProduct(user, product, dto);
    }
    return this.cateringService.updateCateringProduct(user, product, dto);
  }

  async deleteProduct(
    user: AuthenticatedUser,
    productId: number,
  ): Promise<void> {
    const product =
      await this.marketingSharedService.findProductOrThrow(productId);
    await this.marketingSharedService.ensureMarketingStoreAccess(
      user,
      product.storeId,
      'marketing:manage',
    );
    const voucherOrderCount = await this.prisma.clubVoucherOrder.count({
      where: { productId },
    });
    if (voucherOrderCount > 0) {
      throw new BadRequestException(
        '该商品已有售出团购券，无法删除，请下架处理',
      );
    }
    try {
      await this.prisma.marketingProduct.delete({ where: { id: productId } });
    } catch (error: unknown) {
      throwOnProductDeleteError(error);
    }
  }

  async toggleProduct(
    user: AuthenticatedUser,
    productId: number,
    dto: ToggleMarketingProductDto,
  ): Promise<MarketingProductDto> {
    const product =
      await this.marketingSharedService.findProductOrThrow(productId);
    await this.marketingSharedService.ensureMarketingStoreAccess(
      user,
      product.storeId,
      'marketing:manage',
    );
    const usage = await this.resolveStoreUsage(product.storeId);
    this.assertProductUsage(product, usage);
    if (usage === 'scan_ordering' && dto.isActive) {
      await this.cateringService.assertCateringProductListable(product);
    }
    if (usage === 'space' && dto.isActive) {
      await this.spaceProductsService.assertSpaceProductListable(product);
    }
    const updated = await this.prisma.marketingProduct.update({
      where: { id: productId },
      data: { isActive: dto.isActive },
      include: MARKETING_PRODUCT_ROW_INCLUDE,
    });
    return mapProductRow(toProductRow(updated));
  }

  calculateTimingPrice(
    dto: CalculateTimingPriceDto,
  ): CalculateTimingPriceResponseDto {
    return calculateTimingPrice(dto);
  }

  /** 空间/通用营销商品保持既有创建链路，usage 固定 space */
  private async createSpaceProduct(
    storeId: number,
    dto: CreateMarketingProductDto,
  ): Promise<MarketingProductDto> {
    assertOriginalPriceNotLessThanPrice(dto.price, dto.originalPrice);
    const billing = resolveCreatedProductBilling(dto);
    try {
      const created = await this.prisma.marketingProduct.create({
        data: buildProductCreateData({
          storeId,
          dto,
          billing,
          usage: 'space',
          packageVersion: 0,
        }),
        include: MARKETING_PRODUCT_ROW_INCLUDE,
      });
      return mapProductRow(toProductRow(created));
    } catch (error: unknown) {
      throwOnProductWriteError(error);
    }
  }

  /** 空间/通用商品更新保持既有链路；库存变更带原值条件更新避免覆盖同期扣减 */
  private async updateSpaceProduct(
    product: MarketingProductRow,
    dto: UpdateMarketingProductDto,
  ): Promise<MarketingProductDto> {
    const billing = resolveUpdatedProductBilling(product, dto);
    const data = buildProductUpdateData({ dto, billing });
    try {
      if (dto.stock != null && dto.stockBase !== undefined) {
        const { stock: _stock, ...rest } = data;
        const updated = await this.prisma.marketingProduct.updateMany({
          where: { id: product.id, stock: dto.stockBase },
          data: { ...rest, stock: dto.stock },
        });
        if (updated.count !== 1) {
          throw new ConflictException('商品库存已变化，请刷新后重试');
        }
        const latest = await this.prisma.marketingProduct.findUniqueOrThrow({
          where: { id: product.id },
          include: MARKETING_PRODUCT_ROW_INCLUDE,
        });
        return mapProductRow(toProductRow(latest));
      }
      const updated = await this.prisma.marketingProduct.update({
        where: { id: product.id },
        data,
        include: MARKETING_PRODUCT_ROW_INCLUDE,
      });
      return mapProductRow(toProductRow(updated));
    } catch (error: unknown) {
      throwOnProductWriteError(error);
    }
  }

  private readRawSpacePackage(
    dto: CreateMarketingProductDto | UpdateMarketingProductDto,
  ): unknown {
    return (dto as { spacePackage?: unknown }).spacePackage;
  }

  private assertProductUsage(
    product: MarketingProductRow,
    usage: VoucherUsageValue,
  ): void {
    if (product.usage !== usage) {
      throw new BadRequestException(
        '商品用途与当前门店业态不一致，请刷新后重试',
      );
    }
  }

  private async resolveStoreUsage(storeId: number): Promise<VoucherUsageValue> {
    const caps =
      await this.storeBusinessCapabilityService.getCapabilitiesByStoreId(
        storeId,
      );
    if (caps.isCateringStore) return 'scan_ordering';
    if (caps.isGeneralStore) return 'space';
    throw new ForbiddenException('当前门店业态未知，暂不可操作营销商品');
  }

  private async ensureCategoryBelongsToStore(
    storeId: number,
    categoryId: number,
  ): Promise<void> {
    const category =
      await this.marketingSharedService.findProductCategoryOrThrow(categoryId);
    if (category.storeId !== storeId) {
      throw new BadRequestException('产品分类不属于当前门店');
    }
  }
}
