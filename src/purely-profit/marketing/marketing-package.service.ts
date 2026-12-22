// 固定套餐模板服务：菜单校验、当前版本读取、不可变模板版本落库与定价依据快照
import { BadRequestException, Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import { Money } from '../../shared/money.utils';
import type { MarketingProductPackageItemInputDto } from './dto/marketing-product-package.dto';
import type { VoucherUsageValue } from './marketing.enums';
import {
  normalizePackageItemInputs,
  validatePackageItemsAgainstMenu,
  type NormalizedPackageItemSnapshot,
  type PackageMenuProductRecord,
} from './marketing-package.validator';

/** 事务内与事务外共用的 Prisma 客户端 */
export type MarketingPackageDbClient = PrismaService | Prisma.TransactionClient;

/** 固定套餐模板读取菜单商品时的统一 include 口径 */
const PACKAGE_MENU_PRODUCT_INCLUDE = {
  category: {
    select: {
      id: true,
      storeId: true,
      name: true,
      isActive: true,
      deletedAt: true,
    },
  },
  specGroups: {
    orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
    include: {
      options: {
        orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
      },
    },
  },
} satisfies Prisma.ScanOrderingMenuProductInclude;

/** 写入套餐模板版本的参数 */
export interface CreatePackageVersionParams {
  productId: number;
  version: number;
  usage: VoucherUsageValue;
  packageName: string;
  rightsDescription: string | null;
  personCount: number | null;
  validDays: number;
  pricingBasis: Prisma.InputJsonValue;
  createdByStaffId: number | null;
  items: NormalizedPackageItemSnapshot[];
}

/** 模板版本定价依据输入（金额单位：分） */
export interface PackagePricingBasisInput {
  priceFen: number;
  originalPriceFen: number | null;
  costPriceFen: number | null;
  usage: VoucherUsageValue;
  validDays: number;
  personCount: number | null;
  packageOriginalAmountFen: number;
}

@Injectable()
export class MarketingPackageService {
  /**
   * 校验并生成固定套餐快照明细：菜单商品必须属于当前门店、未删除且分类/商品启用，
   * 规格归属与必选/单选/多选/数量边界全部满足后返回可直接写版本的快照。
   */
  async resolveItemsForSave(
    db: MarketingPackageDbClient,
    storeId: number,
    rawItems: ReadonlyArray<MarketingProductPackageItemInputDto> | undefined,
  ): Promise<NormalizedPackageItemSnapshot[]> {
    const inputs = normalizePackageItemInputs(rawItems);
    if (inputs.length === 0) return [];
    const productIds = Array.from(
      new Set(inputs.map((item) => item.menuProductId)),
    );
    const menuProducts = await db.scanOrderingMenuProduct.findMany({
      where: { id: { in: productIds }, storeId, deletedAt: null },
      include: PACKAGE_MENU_PRODUCT_INCLUDE,
    });
    if (menuProducts.length !== productIds.length) {
      throw new BadRequestException(
        '套餐明细包含不存在、已删除或不属于当前门店的菜品，请刷新后重试',
      );
    }
    return validatePackageItemsAgainstMenu(
      storeId,
      menuProducts as PackageMenuProductRecord[],
      inputs,
    );
  }

  /** 读取当前套餐模板版本的明细快照（用于 PATCH 未改套餐时沿用原配置） */
  async loadCurrentVersionItems(
    db: MarketingPackageDbClient,
    productId: number,
    version: number,
  ): Promise<NormalizedPackageItemSnapshot[]> {
    if (version <= 0) return [];
    const record = await db.marketingProductPackageVersion.findFirst({
      where: { productId, version },
      include: {
        items: {
          orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
          include: {
            specs: { orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }] },
          },
        },
      },
    });
    if (!record) return [];
    return record.items.map((item) => ({
      menuProductId: item.menuProductId,
      menuProductNameSnapshot: item.menuProductNameSnapshot,
      imageUrlSnapshot: item.imageUrlSnapshot,
      categoryNameSnapshot: item.categoryNameSnapshot,
      specSignature: item.specSignature,
      quantity: item.quantity,
      basePriceFen: item.basePriceFen,
      specExtraAmountFen: item.specExtraAmountFen,
      unitPriceFen: item.unitPriceFen,
      lineAmountFen: item.lineAmountFen,
      sortOrder: item.sortOrder,
      specs: item.specs.map((spec) => ({
        specOptionId: spec.specOptionId,
        specGroupNameSnapshot: spec.specGroupNameSnapshot,
        specOptionNameSnapshot: spec.specOptionNameSnapshot,
        extraPriceFen: spec.extraPriceFen,
        sortOrder: spec.sortOrder,
      })),
    }));
  }

  /** 在一个事务内写入不可变套餐模板版本及其明细/规格快照 */
  async createVersion(
    tx: Prisma.TransactionClient,
    params: CreatePackageVersionParams,
  ): Promise<{ id: number; originalAmountFen: number }> {
    const originalAmount = Money.sum(
      params.items.map((item) => Money.fromDbCents(item.lineAmountFen)),
    );
    const created = await tx.marketingProductPackageVersion.create({
      data: {
        productId: params.productId,
        version: params.version,
        usage: params.usage,
        packageName: params.packageName,
        rightsDescription: params.rightsDescription,
        personCount: params.personCount,
        validDays: params.validDays,
        originalAmountFen: originalAmount.toDbCents(),
        pricingBasis: params.pricingBasis,
        createdByStaffId: params.createdByStaffId,
        items: {
          create: params.items.map((item) => ({
            menuProductId: item.menuProductId,
            menuProductNameSnapshot: item.menuProductNameSnapshot,
            imageUrlSnapshot: item.imageUrlSnapshot,
            categoryNameSnapshot: item.categoryNameSnapshot,
            specSignature: item.specSignature,
            quantity: item.quantity,
            basePriceFen: item.basePriceFen,
            specExtraAmountFen: item.specExtraAmountFen,
            unitPriceFen: item.unitPriceFen,
            lineAmountFen: item.lineAmountFen,
            sortOrder: item.sortOrder,
            specs: {
              create: item.specs.map((spec) => ({
                specOptionId: spec.specOptionId,
                specGroupNameSnapshot: spec.specGroupNameSnapshot,
                specOptionNameSnapshot: spec.specOptionNameSnapshot,
                extraPriceFen: spec.extraPriceFen,
                sortOrder: spec.sortOrder,
              })),
            },
          })),
        },
      },
      select: { id: true },
    });
    return { id: created.id, originalAmountFen: originalAmount.toDbCents() };
  }

  /** 构建模板版本定价依据快照（JSON 仅作追溯展示） */
  buildPricingBasis(input: PackagePricingBasisInput): Prisma.InputJsonValue {
    const basis = {
      priceFen: input.priceFen,
      originalPriceFen: input.originalPriceFen,
      costPriceFen: input.costPriceFen,
      usage: input.usage,
      validDays: input.validDays,
      personCount: input.personCount,
      packageOriginalAmountFen: input.packageOriginalAmountFen,
      pricingSource: 'marketing_product_package_version',
    };
    return basis as Prisma.InputJsonValue;
  }
}
