// 餐饮固定套餐营销商品写编排：校验套餐/售价并在单事务内写商品、不可变版本与激活校验
import {
  BadRequestException,
  ConflictException,
  Injectable,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { AuthenticatedUser } from '../auth/strategies/jwt.strategy';
import { PrismaService } from '../../prisma/prisma.service';
import { Money } from '../../shared/money.utils';
import type { MarketingProductPackageItemInputDto } from './dto/marketing-product-package.dto';
import type { MarketingProductDto as MarketingProductResponseDto } from './dto/marketing-product.response.dto';
import type {
  CreateMarketingProductDto,
  UpdateMarketingProductDto,
} from './dto/marketing-product.dto';
import { mapProductRow } from './marketing.mapper';
import { MarketingPackageService } from './marketing-package.service';
import {
  assertCateringProductFields,
  resolveEffectiveValidDays,
  type NormalizedPackageItemSnapshot,
} from './marketing-package.validator';
import type { MarketingProductRow } from './marketing.types';
import { assertOriginalPriceNotLessThanPrice } from './marketing-products.billing';
import {
  assertCateringPackageListable,
  buildCateringBilling,
  buildCateringUpdateData,
  resolveCateringEffectiveFields,
  resolveCreatedByStaffId,
  shouldCreateCateringVersion,
  sumPackageLineAmountsFen,
} from './marketing-products-catering.helpers';
import { throwOnProductWriteError } from './marketing-products.errors';
import {
  MARKETING_PRODUCT_ROW_INCLUDE,
  buildProductCreateData,
  toProductRow,
  type MarketingProductRecord,
} from './marketing-products.mapper';
/** 固定套餐写事务上限：最多 50 行 × 规格嵌套写，留足余量 */
const MARKETING_PACKAGE_TX_TIMEOUT_MS = 15_000;

/** 餐饮固定套餐营销商品服务（独立于通用商品编排，便于控制文件与函数规模） */
@Injectable()
export class MarketingProductsCateringService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly packageService: MarketingPackageService,
  ) {}

  async createCateringProduct(
    user: AuthenticatedUser,
    storeId: number,
    dto: CreateMarketingProductDto,
  ): Promise<MarketingProductResponseDto> {
    assertCateringProductFields(dto);
    assertOriginalPriceNotLessThanPrice(dto.price, dto.originalPrice);
    const createdByStaffId = resolveCreatedByStaffId(user, storeId);
    try {
      const created = await this.prisma.$transaction(
        (tx) =>
          this.createWithinTransaction(tx, {
            storeId,
            dto,
            createdByStaffId,
          }),
        { timeout: MARKETING_PACKAGE_TX_TIMEOUT_MS },
      );
      return mapProductRow(toProductRow(created));
    } catch (error: unknown) {
      if (error instanceof BadRequestException) throw error;
      throwOnProductWriteError(error);
    }
  }

  async updateCateringProduct(
    user: AuthenticatedUser,
    product: MarketingProductRow,
    dto: UpdateMarketingProductDto,
  ): Promise<MarketingProductResponseDto> {
    assertCateringProductFields(dto);
    if (
      dto.packageVersionBase !== undefined &&
      product.packageVersion !== dto.packageVersionBase
    ) {
      throw new ConflictException('商品套餐已被其他店员更新，请刷新后重试');
    }
    const effective = resolveCateringEffectiveFields(product, dto);
    assertOriginalPriceNotLessThanPrice(
      effective.priceYuan,
      effective.originalPriceYuan,
    );
    const createNewVersion = shouldCreateCateringVersion(dto);
    const createdByStaffId = resolveCreatedByStaffId(user, product.storeId);
    try {
      const updated = await this.prisma.$transaction(
        (tx) =>
          this.updateWithinTransaction(tx, {
            product,
            dto,
            effective,
            createNewVersion,
            createdByStaffId,
          }),
        { timeout: MARKETING_PACKAGE_TX_TIMEOUT_MS },
      );
      return mapProductRow(toProductRow(updated));
    } catch (error: unknown) {
      if (error instanceof BadRequestException) throw error;
      throwOnProductWriteError(error);
    }
  }

  /** 上架前强制校验当前版本套餐非空、仍可履约且售价不超过套餐原价合计 */
  async assertCateringProductListable(
    product: MarketingProductRow,
  ): Promise<void> {
    if (product.packageVersion <= 0 || product.packageItems.length === 0) {
      throw new BadRequestException(
        '套餐明细为空，不能上架，请先配置固定套餐内容',
      );
    }
    const inputs: MarketingProductPackageItemInputDto[] =
      product.packageItems.map((item) => ({
        menuProductId: item.menuProductId,
        specOptionIds: item.specOptionIds,
        quantity: item.quantity,
        sortOrder: item.sortOrder,
      }));
    const items = await this.packageService.resolveItemsForSave(
      this.prisma,
      product.storeId,
      inputs,
    );
    const originalAmountFen = sumPackageLineAmountsFen(items);
    if (product.price > originalAmountFen) {
      throw new BadRequestException(
        '套餐售价不得高于套餐菜品原价合计，请先调整套餐或售价',
      );
    }
  }

  private async createWithinTransaction(
    tx: Prisma.TransactionClient,
    params: {
      storeId: number;
      dto: CreateMarketingProductDto;
      createdByStaffId: number | null;
    },
  ): Promise<MarketingProductRecord> {
    const { storeId, dto, createdByStaffId } = params;
    const items = await this.packageService.resolveItemsForSave(
      tx,
      storeId,
      dto.packageItems,
    );
    if (items.length === 0) {
      throw new BadRequestException(
        '餐饮团购券必须配置固定套餐内容，请至少选择一道菜品',
      );
    }
    const originalAmountFen = sumPackageLineAmountsFen(items);
    const priceFen = Money.fromInputYuan(dto.price).toDbCents();
    if (priceFen > originalAmountFen) {
      throw new BadRequestException('套餐售价不得高于套餐菜品原价合计');
    }
    const product = await tx.marketingProduct.create({
      data: buildProductCreateData({
        storeId,
        dto,
        billing: buildCateringBilling(dto.validDays ?? null),
        usage: 'scan_ordering',
        packageVersion: 1,
        forcedType: 'voucher',
      }),
    });
    await this.writeVersion(tx, {
      createdByStaffId,
      product,
      version: 1,
      items,
      packageName: product.name,
      rightsDescription: product.description,
      personCount: product.personCount,
      validDays: product.validDays,
      originalAmountFen,
    });
    return tx.marketingProduct.findUniqueOrThrow({
      where: { id: product.id },
      include: MARKETING_PRODUCT_ROW_INCLUDE,
    });
  }

  private async updateWithinTransaction(
    tx: Prisma.TransactionClient,
    params: {
      product: MarketingProductRow;
      dto: UpdateMarketingProductDto;
      effective: ReturnType<typeof resolveCateringEffectiveFields>;
      createNewVersion: boolean;
      createdByStaffId: number | null;
    },
  ): Promise<MarketingProductRecord> {
    const { product, dto, effective, createNewVersion, createdByStaffId } =
      params;
    const items =
      dto.packageItems !== undefined
        ? await this.packageService.resolveItemsForSave(
            tx,
            product.storeId,
            dto.packageItems,
          )
        : await this.packageService.loadCurrentVersionItems(
            tx,
            product.id,
            product.packageVersion,
          );
    const originalAmountFen = sumPackageLineAmountsFen(items);
    assertCateringPackageListable(
      product.isActive,
      items,
      effective.priceFen,
      originalAmountFen,
    );
    const nextVersion = createNewVersion
      ? product.packageVersion + 1
      : undefined;
    const data = buildCateringUpdateData(dto, effective, nextVersion);
    const hasStockCondition = dto.stock != null && dto.stockBase !== undefined;
    const hasVersionCondition = dto.packageVersionBase !== undefined;
    let saved: MarketingProductRecord;
    if (hasStockCondition || hasVersionCondition) {
      const where: Prisma.MarketingProductWhereInput = { id: product.id };
      if (hasStockCondition) where.stock = dto.stockBase;
      if (hasVersionCondition) where.packageVersion = dto.packageVersionBase;
      const { stock: _stock, ...rest } = data;
      const updateData: Prisma.MarketingProductUncheckedUpdateManyInput = {
        ...rest,
      };
      if (hasStockCondition && dto.stock != null) {
        updateData.stock = dto.stock;
      }
      const updated = await tx.marketingProduct.updateMany({
        where,
        data: updateData,
      });
      if (updated.count !== 1) {
        throw new ConflictException(
          hasStockCondition
            ? '商品库存已变化，请刷新后重试'
            : '商品套餐已被其他店员更新，请刷新后重试',
        );
      }
      saved = await tx.marketingProduct.findUniqueOrThrow({
        where: { id: product.id },
        include: MARKETING_PRODUCT_ROW_INCLUDE,
      });
    } else {
      saved = await tx.marketingProduct.update({
        where: { id: product.id },
        data,
        include: MARKETING_PRODUCT_ROW_INCLUDE,
      });
    }
    if (nextVersion !== undefined) {
      await this.writeVersion(tx, {
        createdByStaffId,
        product: saved,
        version: nextVersion,
        items,
        packageName: effective.name,
        rightsDescription: effective.description,
        personCount: effective.personCount,
        validDays: effective.validDays,
        originalAmountFen,
      });
    }
    return tx.marketingProduct.findUniqueOrThrow({
      where: { id: product.id },
      include: MARKETING_PRODUCT_ROW_INCLUDE,
    });
  }

  private async writeVersion(
    tx: Prisma.TransactionClient,
    params: {
      createdByStaffId: number | null;
      product: VersionProductSnapshot;
      version: number;
      items: NormalizedPackageItemSnapshot[];
      packageName: string;
      rightsDescription: string | null;
      personCount: number | null;
      validDays: number | null;
      originalAmountFen: number;
    },
  ): Promise<void> {
    const effectiveValidDays = resolveEffectiveValidDays(params.validDays);
    await this.packageService.createVersion(tx, {
      productId: params.product.id,
      version: params.version,
      usage: 'scan_ordering',
      packageName: params.packageName,
      rightsDescription: params.rightsDescription,
      personCount: params.personCount,
      validDays: effectiveValidDays,
      pricingBasis: this.packageService.buildPricingBasis({
        priceFen: params.product.price,
        originalPriceFen: params.product.originalPrice,
        costPriceFen: params.product.costPrice,
        usage: 'scan_ordering',
        validDays: effectiveValidDays,
        personCount: params.personCount,
        packageOriginalAmountFen: params.originalAmountFen,
      }),
      createdByStaffId: params.createdByStaffId,
      items: params.items,
    });
  }
}

interface VersionProductSnapshot {
  id: number;
  name: string;
  description: string | null;
  personCount: number | null;
  validDays: number | null;
  price: number;
  originalPrice: number | null;
  costPrice: number | null;
}
