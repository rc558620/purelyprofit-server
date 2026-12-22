// 非餐饮空间商品写编排：普通团购券保持原链路；新增空间套餐（版本化快照、不可原地互转、并发写保护）
import {
  BadRequestException,
  ConflictException,
  Injectable,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Prisma } from '@prisma/client';
import type { AuthenticatedUser } from '../auth/strategies/jwt.strategy';
import { PrismaService } from '../../prisma/prisma.service';
import { Money } from '../../shared/money.utils';
import type { MarketingProductDto as MarketingProductResponseDto } from './dto/marketing-product.response.dto';
import type {
  CreateMarketingProductDto,
  UpdateMarketingProductDto,
} from './dto/marketing-product.dto';
import { mapProductRow } from './marketing.mapper';
import { MarketingSpacePackageService } from './marketing-space-package.service';
import { resolveEffectiveValidDays } from './marketing-package.validator';
import type { MarketingProductRow } from './marketing.types';
import {
  assertOriginalPriceNotLessThanPrice,
  resolveUpdatedProductBilling,
} from './marketing-products.billing';

import { resolveCreatedByStaffId } from './marketing-products-catering.helpers';
import {
  assertSpacePackagePriceWithinOriginal,
  type NormalizedSpacePackageSnapshot,
} from './marketing-space-package.validator';
import {
  buildSpacePackageBilling,
  buildSpacePackageUpdateData,
  resolveSpaceEffectiveFields,
  shouldCreateSpaceVersion,
} from './marketing-products-space.helpers';
import { throwOnProductWriteError } from './marketing-products.errors';
import {
  MARKETING_PRODUCT_ROW_INCLUDE,
  buildProductCreateData,
  buildProductUpdateData,
  toProductRow,
} from './marketing-products.mapper';

const SPACE_PACKAGE_TX_TIMEOUT_MS = 15_000;

/** 非餐饮空间商品服务（普通空间券 + 空间套餐） */
@Injectable()
export class MarketingProductsSpaceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly spacePackageService: MarketingSpacePackageService,
    private readonly configService: ConfigService,
  ) {}

  /** 空间套餐创建入口（普通空间券由 MarketingProductsService 原链路处理） */
  async createSpaceProduct(
    user: AuthenticatedUser,
    storeId: number,
    dto: CreateMarketingProductDto,
  ): Promise<MarketingProductResponseDto> {
    return this.createSpacePackageProduct(user, storeId, dto);
  }

  /** 空间套餐编辑入口（普通空间券由 MarketingProductsService 原链路处理） */
  async updateSpaceProduct(
    user: AuthenticatedUser,
    product: MarketingProductRow,
    dto: UpdateMarketingProductDto,
  ): Promise<MarketingProductResponseDto> {
    return this.updateSpacePackageProduct(user, product, dto);
  }

  /** 上架前校验：空间套餐需当前版本可履约；普通券维持原行为 */
  async assertSpaceProductListable(
    product: MarketingProductRow,
    nextPriceFen?: number,
  ): Promise<void> {
    if (product.packageKind !== 'space_fixed') return;
    await this.spacePackageService.assertListable(
      this.prisma,
      product.storeId,
      product.id,
      product.packageVersion,
      nextPriceFen ?? product.price,
    );
  }

  /** 空间套餐创建：单事务写商品 + 不可变版本 + 明细/适用类型快照 */
  private async createSpacePackageProduct(
    user: AuthenticatedUser,
    storeId: number,
    dto: CreateMarketingProductDto,
  ): Promise<MarketingProductResponseDto> {
    this.assertSpacePackageEnabled();
    if (dto.type !== undefined && dto.type !== 'voucher') {
      throw new BadRequestException('团购套餐必须是团购券商品类型');
    }
    assertOriginalPriceNotLessThanPrice(dto.price, dto.originalPrice);
    const snapshot = await this.spacePackageService.resolveForSave(
      this.prisma,
      storeId,
      dto.spacePackage!,
    );
    const priceFen = Money.fromInputYuan(dto.price).toDbCents();
    assertSpacePackagePriceWithinOriginal(priceFen, snapshot.originalAmountFen);
    const createdByStaffId = resolveCreatedByStaffId(user, storeId);
    try {
      const created = await this.prisma.$transaction(
        async (tx) => {
          const product = await tx.marketingProduct.create({
            data: {
              ...buildProductCreateData({
                storeId,
                dto,
                billing: buildSpacePackageBilling(dto.validDays ?? null),
                usage: 'space',
                packageVersion: 1,
                forcedType: 'voucher',
              }),
              type: 'voucher',
              durationMinutes: null,
            },
          });
          await this.writeSpaceVersion(tx, {
            product,
            version: 1,
            snapshot,
            effective: {
              name: product.name,
              description: product.description,
              personCount: product.personCount,
              validDays: resolveEffectiveValidDays(product.validDays),
              priceFen: product.price,
              originalPriceFen: product.originalPrice,
              costPriceFen: product.costPrice,
            },
            createdByStaffId,
          });
          return tx.marketingProduct.findUniqueOrThrow({
            where: { id: product.id },
            include: MARKETING_PRODUCT_ROW_INCLUDE,
          });
        },
        { timeout: SPACE_PACKAGE_TX_TIMEOUT_MS },
      );
      return mapProductRow(toProductRow(created));
    } catch (error: unknown) {
      if (error instanceof BadRequestException) throw error;
      throwOnProductWriteError(error);
    }
  }

  /** 空间套餐编辑：版本并发写保护 + 旧端漏传字段不清权益 + 修改即生成新版本；支持与普通团购券互转 */
  private async updateSpacePackageProduct(
    user: AuthenticatedUser,
    product: MarketingProductRow,
    dto: UpdateMarketingProductDto,
  ): Promise<MarketingProductResponseDto> {
    if (product.packageKind === 'none') {
      return this.convertVoucherToSpacePackage(user, product, dto);
    }
    if (dto.clearSpacePackage === true) {
      return this.convertSpacePackageToVoucher(user, product, dto);
    }
    this.assertSpacePackageEnabled();
    if (this.readRawSpacePackage(dto) === null) {
      throw new BadRequestException(
        '空间套餐内容不能清空，如需调整请提交完整套餐内容',
      );
    }
    if (
      dto.packageVersionBase !== undefined &&
      product.packageVersion !== dto.packageVersionBase
    ) {
      throw new ConflictException('商品套餐已被其他店员更新，请刷新后重试');
    }
    const currentSnapshot = product.spacePackage;
    if (!currentSnapshot) {
      throw new BadRequestException(
        '商品空间套餐版本快照缺失，无法继续编辑，请重新配置并保存',
      );
    }
    const effective = resolveSpaceEffectiveFields(product, dto);
    assertOriginalPriceNotLessThanPrice(
      effective.priceYuan,
      effective.originalPriceYuan,
    );
    const createdByStaffId = resolveCreatedByStaffId(user, product.storeId);
    const baseVersion = product.packageVersion;
    try {
      const updated = await this.prisma.$transaction(
        async (tx) => {
          const snapshot =
            this.readRawSpacePackage(dto) !== undefined
              ? await this.spacePackageService.resolveForSave(
                  tx,
                  product.storeId,
                  dto.spacePackage!,
                )
              : currentSnapshot;
          if (product.isActive) {
            await this.spacePackageService.assertSnapshotFeasible(
              tx,
              product.storeId,
              snapshot,
              effective.priceFen,
            );
          } else {
            assertSpacePackagePriceWithinOriginal(
              effective.priceFen,
              snapshot.originalAmountFen,
            );
          }
          const nextVersion = shouldCreateSpaceVersion(dto)
            ? baseVersion + 1
            : undefined;
          await this.persistSpaceProductUpdate(tx, {
            product,
            dto,
            effective,
            baseVersion,
            nextVersion,
          });
          if (nextVersion !== undefined) {
            await this.writeSpaceVersion(tx, {
              product: {
                id: product.id,
                name: effective.name,
                description: effective.description,
                personCount: effective.personCount,
                validDays: effective.validDays,
              },
              version: nextVersion,
              snapshot,
              effective: {
                ...effective,
                validDays: resolveEffectiveValidDays(effective.validDays),
              },
              createdByStaffId,
            });
          }
          return tx.marketingProduct.findUniqueOrThrow({
            where: { id: product.id },
            include: MARKETING_PRODUCT_ROW_INCLUDE,
          });
        },
        { timeout: SPACE_PACKAGE_TX_TIMEOUT_MS },
      );
      return mapProductRow(toProductRow(updated));
    } catch (error: unknown) {
      if (
        error instanceof BadRequestException ||
        error instanceof ConflictException
      ) {
        throw error;
      }
      throwOnProductWriteError(error);
    }
  }

  private async persistSpaceProductUpdate(
    tx: Prisma.TransactionClient,
    params: {
      product: MarketingProductRow;
      dto: UpdateMarketingProductDto;
      effective: ReturnType<typeof resolveSpaceEffectiveFields>;
      baseVersion: number;
      nextVersion: number | undefined;
    },
  ): Promise<void> {
    const { product, dto, effective, baseVersion, nextVersion } = params;
    const data = buildSpacePackageUpdateData(dto, effective, nextVersion);
    const hasStockCondition = dto.stock != null && dto.stockBase !== undefined;
    const { stock: _stock, ...rest } = data;
    const updateData: Prisma.MarketingProductUncheckedUpdateManyInput = {
      ...rest,
    };
    if (hasStockCondition && dto.stock != null) {
      updateData.stock = dto.stock;
    }
    const where: Prisma.MarketingProductWhereInput = {
      id: product.id,
      packageVersion: baseVersion,
    };
    if (hasStockCondition) where.stock = dto.stockBase;
    const saved = await tx.marketingProduct.updateMany({
      where,
      data: updateData,
    });
    if (saved.count !== 1) {
      throw new ConflictException(
        hasStockCondition
          ? '商品套餐或库存已变化，请刷新后重试'
          : '商品套餐已被其他店员更新，请刷新后重试',
      );
    }
  }

  /** 普通团购券 → 团购套餐：生成首个（或后续）不可变版本并绑定到商品 */
  private async convertVoucherToSpacePackage(
    user: AuthenticatedUser,
    product: MarketingProductRow,
    dto: UpdateMarketingProductDto,
  ): Promise<MarketingProductResponseDto> {
    this.assertSpacePackageEnabled();
    if (
      dto.packageVersionBase !== undefined &&
      product.packageVersion !== dto.packageVersionBase
    ) {
      throw new ConflictException('商品套餐已被其他店员更新，请刷新后重试');
    }
    if (!dto.spacePackage) {
      throw new BadRequestException('请先配置套餐内容');
    }
    const effective = resolveSpaceEffectiveFields(product, dto);
    assertOriginalPriceNotLessThanPrice(
      effective.priceYuan,
      effective.originalPriceYuan,
    );
    const createdByStaffId = resolveCreatedByStaffId(user, product.storeId);
    try {
      const updated = await this.prisma.$transaction(
        async (tx) => {
          const snapshot = await this.spacePackageService.resolveForSave(
            tx,
            product.storeId,
            dto.spacePackage!,
          );
          if (product.isActive) {
            await this.spacePackageService.assertSnapshotFeasible(
              tx,
              product.storeId,
              snapshot,
              effective.priceFen,
            );
          } else {
            assertSpacePackagePriceWithinOriginal(
              effective.priceFen,
              snapshot.originalAmountFen,
            );
          }
          const latestVersion =
            await tx.marketingProductPackageVersion.findFirst({
              where: { productId: product.id },
              orderBy: { version: 'desc' },
              select: { version: true },
            });
          const nextVersion = (latestVersion?.version ?? 0) + 1;
          await this.persistSpaceProductUpdate(tx, {
            product,
            dto,
            effective,
            baseVersion: product.packageVersion,
            nextVersion,
          });
          await this.writeSpaceVersion(tx, {
            product: {
              id: product.id,
              name: effective.name,
              description: effective.description,
              personCount: effective.personCount,
              validDays: effective.validDays,
            },
            version: nextVersion,
            snapshot,
            effective: {
              ...effective,
              validDays: resolveEffectiveValidDays(effective.validDays),
            },
            createdByStaffId,
          });
          return tx.marketingProduct.findUniqueOrThrow({
            where: { id: product.id },
            include: MARKETING_PRODUCT_ROW_INCLUDE,
          });
        },
        { timeout: SPACE_PACKAGE_TX_TIMEOUT_MS },
      );
      return mapProductRow(toProductRow(updated));
    } catch (error: unknown) {
      if (
        error instanceof BadRequestException ||
        error instanceof ConflictException
      ) {
        throw error;
      }
      throwOnProductWriteError(error);
    }
  }

  /** 团购套餐 → 普通团购券：当前套餐版本清零，历史版本保留供已售券追溯 */
  private async convertSpacePackageToVoucher(
    user: AuthenticatedUser,
    product: MarketingProductRow,
    dto: UpdateMarketingProductDto,
  ): Promise<MarketingProductResponseDto> {
    if (
      dto.packageVersionBase !== undefined &&
      product.packageVersion !== dto.packageVersionBase
    ) {
      throw new ConflictException('商品套餐已被其他店员更新，请刷新后重试');
    }
    const effective = resolveSpaceEffectiveFields(product, dto);
    assertOriginalPriceNotLessThanPrice(
      effective.priceYuan,
      effective.originalPriceYuan,
    );
    const billing = resolveUpdatedProductBilling(product, {
      ...dto,
      type: 'voucher',
    });
    const data = buildProductUpdateData({
      dto,
      billing,
      packageVersion: 0,
    });
    const baseData: Prisma.MarketingProductUncheckedUpdateManyInput = {
      ...data,
      type: 'voucher',
      usage: 'space',
    };
    const hasStockCondition = dto.stock != null && dto.stockBase !== undefined;
    const { stock: _stock, ...rest } = baseData;
    const updateData: Prisma.MarketingProductUncheckedUpdateManyInput = {
      ...rest,
      ...(hasStockCondition && dto.stock != null ? { stock: dto.stock } : {}),
    };
    const where: Prisma.MarketingProductWhereInput = {
      id: product.id,
      packageVersion: product.packageVersion,
      ...(hasStockCondition ? { stock: dto.stockBase } : {}),
    };
    try {
      const saved = await this.prisma.marketingProduct.updateMany({
        where,
        data: updateData,
      });
      if (saved.count !== 1) {
        throw new ConflictException(
          hasStockCondition
            ? '商品套餐或库存已变化，请刷新后重试'
            : '商品套餐已被其他店员更新，请刷新后重试',
        );
      }
      const latest = await this.prisma.marketingProduct.findUniqueOrThrow({
        where: { id: product.id },
        include: MARKETING_PRODUCT_ROW_INCLUDE,
      });
      return mapProductRow(toProductRow(latest));
    } catch (error: unknown) {
      if (
        error instanceof BadRequestException ||
        error instanceof ConflictException
      ) {
        throw error;
      }
      throwOnProductWriteError(error);
    }
  }

  private async writeSpaceVersion(
    tx: Prisma.TransactionClient,
    params: {
      product: {
        id: number;
        name: string;
        description: string | null;
        personCount: number | null;
        validDays: number | null;
      };
      version: number;
      snapshot: NormalizedSpacePackageSnapshot;
      effective: {
        name: string;
        description: string | null;
        personCount: number | null;
        validDays: number;
        priceFen: number;
        originalPriceFen: number | null;
        costPriceFen: number | null;
      };
      createdByStaffId: number | null;
    },
  ): Promise<void> {
    await this.spacePackageService.createVersion(tx, {
      productId: params.product.id,
      version: params.version,
      packageName: params.effective.name,
      rightsDescription: params.effective.description,
      personCount: params.effective.personCount,
      validDays: params.effective.validDays,
      pricingBasis: this.spacePackageService.buildPricingBasis({
        priceFen: params.effective.priceFen,
        originalPriceFen: params.effective.originalPriceFen,
        costPriceFen: params.effective.costPriceFen,
        snapshot: params.snapshot,
        validDays: params.effective.validDays,
        personCount: params.effective.personCount,
      }),
      createdByStaffId: params.createdByStaffId,
      snapshot: params.snapshot,
    });
  }

  private assertSpacePackageEnabled(): void {
    const enabled = this.configService.get<boolean>('spacePackage.enabled');
    if (enabled === false) {
      throw new BadRequestException(
        '空间团购套餐功能已暂停新建与销售，已售团购券仍可正常查询、开台、结账与退款',
      );
    }
  }

  private readRawSpacePackage(
    dto: CreateMarketingProductDto | UpdateMarketingProductDto,
  ): unknown {
    return (dto as { spacePackage?: unknown }).spacePackage;
  }
}
