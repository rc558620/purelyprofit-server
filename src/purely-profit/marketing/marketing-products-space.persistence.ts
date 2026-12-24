// 非餐饮空间商品写路径的事务与落库辅助：版本写入、并发条件更新、商品行回读与互转
import { ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import type {
  CreateMarketingProductDto,
  UpdateMarketingProductDto,
} from './dto/marketing-product.dto';
import { resolveEffectiveValidDays } from './marketing-package.validator';
import type { MarketingProductRow } from './marketing.types';
import type { MarketingSpacePackageService } from './marketing-space-package.service';
import {
  assertSpacePackagePriceWithinOriginal,
  type NormalizedSpacePackageSnapshot,
} from './marketing-space-package.validator';
import {
  assertNoLegacyUnfulfilledVoucherOrders,
  buildSpacePackageBilling,
  buildSpacePackageUpdateData,
  readRawSpacePackage,
  shouldCreateSpaceVersion,
  type SpaceEffectiveFields,
} from './marketing-products-space.helpers';
import {
  MARKETING_PRODUCT_ROW_INCLUDE,
  buildProductCreateData,
  toProductRow,
} from './marketing-products.mapper';

const SPACE_PACKAGE_TX_TIMEOUT_MS = 15_000;

interface SpaceVersionProductFields {
  id: number;
  name: string;
  description: string | null;
  personCount: number | null;
  validDays: number | null;
}

interface SpaceVersionEffectiveFields {
  name: string;
  description: string | null;
  personCount: number | null;
  validDays: number;
  priceFen: number;
  originalPriceFen: number | null;
  costPriceFen: number | null;
}

interface WriteSpaceVersionParams {
  product: SpaceVersionProductFields;
  version: number;
  snapshot: NormalizedSpacePackageSnapshot;
  effective: SpaceVersionEffectiveFields;
  createdByStaffId: number | null;
}

const writeSpaceVersion = async (
  tx: Prisma.TransactionClient,
  spacePackageService: MarketingSpacePackageService,
  params: WriteSpaceVersionParams,
): Promise<void> => {
  await spacePackageService.createVersion(tx, {
    productId: params.product.id,
    version: params.version,
    packageName: params.effective.name,
    rightsDescription: params.effective.description,
    personCount: params.effective.personCount,
    validDays: params.effective.validDays,
    pricingBasis: spacePackageService.buildPricingBasis({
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
};

const writeSpaceVersionWithResolvedDays = async (
  tx: Prisma.TransactionClient,
  spacePackageService: MarketingSpacePackageService,
  input: {
    productId: number;
    version: number;
    snapshot: NormalizedSpacePackageSnapshot;
    effective: SpaceEffectiveFields;
    createdByStaffId: number | null;
  },
): Promise<void> => {
  const { productId, version, snapshot, effective, createdByStaffId } = input;
  await writeSpaceVersion(tx, spacePackageService, {
    product: {
      id: productId,
      name: effective.name,
      description: effective.description,
      personCount: effective.personCount,
      validDays: effective.validDays,
    },
    version,
    snapshot,
    effective: {
      ...effective,
      validDays: resolveEffectiveValidDays(effective.validDays),
    },
    createdByStaffId,
  });
};

const assertSnapshotFeasibleForPersist = async (
  tx: Prisma.TransactionClient,
  spacePackageService: MarketingSpacePackageService,
  input: {
    storeId: number;
    isActive: boolean;
    snapshot: NormalizedSpacePackageSnapshot;
    priceFen: number;
  },
): Promise<void> => {
  if (input.isActive) {
    await spacePackageService.assertSnapshotFeasible(
      tx,
      input.storeId,
      input.snapshot,
      input.priceFen,
    );
    return;
  }
  assertSpacePackagePriceWithinOriginal(
    input.priceFen,
    input.snapshot.originalAmountFen,
  );
};

const resolveUpdatedSnapshot = async (
  tx: Prisma.TransactionClient,
  spacePackageService: MarketingSpacePackageService,
  input: {
    storeId: number;
    dto: UpdateMarketingProductDto;
    currentSnapshot: NormalizedSpacePackageSnapshot;
  },
): Promise<NormalizedSpacePackageSnapshot> =>
  readRawSpacePackage(input.dto) !== undefined
    ? spacePackageService.resolveForSave(
        tx,
        input.storeId,
        input.dto.spacePackage!,
      )
    : input.currentSnapshot;

const persistSpaceProductUpdate = async (
  tx: Prisma.TransactionClient,
  params: {
    product: MarketingProductRow;
    dto: UpdateMarketingProductDto;
    effective: SpaceEffectiveFields;
    baseVersion: number;
    nextVersion: number | undefined;
  },
): Promise<void> => {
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
};

/** 空间套餐创建：单事务写商品 + 不可变版本 + 明细/适用类型快照 */
export const createSpaceProductInTransaction = async (
  prisma: PrismaService,
  spacePackageService: MarketingSpacePackageService,
  input: {
    storeId: number;
    dto: CreateMarketingProductDto;
    snapshot: NormalizedSpacePackageSnapshot;
    createdByStaffId: number | null;
  },
): Promise<MarketingProductRow> => {
  const created = await prisma.$transaction(
    async (tx) => {
      const product = await tx.marketingProduct.create({
        data: {
          ...buildProductCreateData({
            storeId: input.storeId,
            dto: input.dto,
            billing: buildSpacePackageBilling(input.dto.validDays ?? null),
            usage: 'space',
            packageVersion: 1,
            forcedType: 'voucher',
          }),
          type: 'voucher',
          durationMinutes: null,
        },
      });
      await writeSpaceVersion(tx, spacePackageService, {
        product,
        version: 1,
        snapshot: input.snapshot,
        effective: {
          name: product.name,
          description: product.description,
          personCount: product.personCount,
          validDays: resolveEffectiveValidDays(product.validDays),
          priceFen: product.price,
          originalPriceFen: product.originalPrice,
          costPriceFen: product.costPrice,
        },
        createdByStaffId: input.createdByStaffId,
      });
      return tx.marketingProduct.findUniqueOrThrow({
        where: { id: product.id },
        include: MARKETING_PRODUCT_ROW_INCLUDE,
      });
    },
    { timeout: SPACE_PACKAGE_TX_TIMEOUT_MS },
  );
  return toProductRow(created);
};

/** 空间套餐编辑：事务内复检快照、并发条件更新并按需生成新版本 */
export const updateSpaceProductInTransaction = async (
  prisma: PrismaService,
  spacePackageService: MarketingSpacePackageService,
  input: {
    product: MarketingProductRow;
    dto: UpdateMarketingProductDto;
    effective: SpaceEffectiveFields;
    currentSnapshot: NormalizedSpacePackageSnapshot;
    createdByStaffId: number | null;
  },
): Promise<MarketingProductRow> => {
  const { product, dto, effective, currentSnapshot, createdByStaffId } = input;
  const baseVersion = product.packageVersion;
  const updated = await prisma.$transaction(
    async (tx) => {
      const snapshot = await resolveUpdatedSnapshot(tx, spacePackageService, {
        storeId: product.storeId,
        dto,
        currentSnapshot,
      });
      await assertSnapshotFeasibleForPersist(tx, spacePackageService, {
        storeId: product.storeId,
        isActive: product.isActive,
        snapshot,
        priceFen: effective.priceFen,
      });
      const nextVersion = shouldCreateSpaceVersion(dto)
        ? baseVersion + 1
        : undefined;
      await persistSpaceProductUpdate(tx, {
        product,
        dto,
        effective,
        baseVersion,
        nextVersion,
      });
      if (nextVersion !== undefined) {
        await writeSpaceVersionWithResolvedDays(tx, spacePackageService, {
          productId: product.id,
          version: nextVersion,
          snapshot,
          effective,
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
  return toProductRow(updated);
};

/** 普通团购券 → 团购套餐：事务内生成不可变版本并绑定到商品 */
export const convertVoucherToSpacePackageInTransaction = async (
  prisma: PrismaService,
  spacePackageService: MarketingSpacePackageService,
  input: {
    product: MarketingProductRow;
    dto: UpdateMarketingProductDto;
    effective: SpaceEffectiveFields;
    createdByStaffId: number | null;
  },
): Promise<MarketingProductRow> => {
  const { product, dto, effective, createdByStaffId } = input;
  const updated = await prisma.$transaction(
    async (tx) => {
      await assertNoLegacyUnfulfilledVoucherOrders(tx, product.id);
      const snapshot = await spacePackageService.resolveForSave(
        tx,
        product.storeId,
        dto.spacePackage!,
      );
      await assertSnapshotFeasibleForPersist(tx, spacePackageService, {
        storeId: product.storeId,
        isActive: product.isActive,
        snapshot,
        priceFen: effective.priceFen,
      });
      const latestVersion = await tx.marketingProductPackageVersion.findFirst({
        where: { productId: product.id },
        orderBy: { version: 'desc' },
        select: { version: true },
      });
      const nextVersion = (latestVersion?.version ?? 0) + 1;
      await persistSpaceProductUpdate(tx, {
        product,
        dto,
        effective,
        baseVersion: product.packageVersion,
        nextVersion,
      });
      await writeSpaceVersionWithResolvedDays(tx, spacePackageService, {
        productId: product.id,
        version: nextVersion,
        snapshot,
        effective,
        createdByStaffId,
      });
      return tx.marketingProduct.findUniqueOrThrow({
        where: { id: product.id },
        include: MARKETING_PRODUCT_ROW_INCLUDE,
      });
    },
    { timeout: SPACE_PACKAGE_TX_TIMEOUT_MS },
  );
  return toProductRow(updated);
};
