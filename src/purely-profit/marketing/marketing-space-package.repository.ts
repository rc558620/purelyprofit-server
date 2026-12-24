// 非餐饮空间套餐数据访问：门店校验数据加载、不可变版本落库与版本行查询
import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import { resolveAvailableStockMap } from '../goods/inventory/inventory-stock.query';
import {
  MARKETING_SPACE_PACKAGE_VERSION_INCLUDE,
  type MarketingSpacePackageVersionRecord,
} from './marketing-space-package.mapper';
import type {
  NormalizedSpacePackageLineSnapshot,
  NormalizedSpacePackageLineSpecSnapshot,
  NormalizedSpacePackageSnapshot,
  SpacePackageCommissionServiceRecord,
  SpacePackageLineDraft,
  SpacePackageProductRecord,
  SpacePackageSpecGroupRecord,
  SpacePackageSpaceTypeRecord,
  SpacePackageStoreData,
} from './marketing-space-package.validator';

/** 事务内与事务外共用的 Prisma 客户端 */
export type SpacePackageDbClient = PrismaService | Prisma.TransactionClient;

/** 写入空间套餐版本参数（金额单位：分） */
export interface CreateSpacePackageVersionParams {
  productId: number;
  version: number;
  packageName: string;
  rightsDescription: string | null;
  personCount: number | null;
  validDays: number;
  pricingBasis: Prisma.InputJsonValue;
  createdByStaffId: number | null;
  snapshot: NormalizedSpacePackageSnapshot;
}

interface StoreSpecOptionRow {
  id: number;
  name: string;
  extraPrice: number;
  isDefault: boolean;
  isActive: boolean;
  sortOrder: number;
}

interface StoreSpecGroupRow {
  id: number;
  name: string;
  selectionType: string;
  minSelections: number;
  maxSelections: number | null;
  sortOrder: number;
  isActive: boolean;
  options: StoreSpecOptionRow[];
}

interface StoreProductRow {
  id: number;
  storeId: number;
  name: string;
  unit: string;
  category: string;
  image: string | null;
  price: number;
  costPrice: number | null;
  stock: number;
  isActive: boolean;
  deletedAt: Date | null;
  scanOrderingMenuProducts: Array<{ specGroups: StoreSpecGroupRow[] }>;
}

interface StoreCommissionServiceRow {
  id: number;
  storeId: number;
  name: string;
  enabled: boolean;
  deletedAt: Date | null;
}

interface StoreSpaceTypeRow {
  id: number;
  storeId: number;
  name: string;
}

interface StoreSpaceRow {
  id: number;
  storeId: number;
  typeId: number;
}

const collectLineIds = (
  lines: SpacePackageLineDraft[],
  pick: (line: SpacePackageLineDraft) => number | null,
): number[] =>
  Array.from(
    new Set(lines.map(pick).filter((id): id is number => id !== null)),
  );

const mapSpecGroup = (
  group: StoreSpecGroupRow,
): SpacePackageSpecGroupRecord => ({
  id: group.id,
  name: group.name,
  selectionType:
    group.selectionType === 'multiple'
      ? ('multiple' as const)
      : ('single' as const),
  minSelections: group.minSelections,
  maxSelections: group.maxSelections,
  sortOrder: group.sortOrder,
  isActive: group.isActive,
  options: group.options.map((option) => ({
    id: option.id,
    name: option.name,
    extraPrice: option.extraPrice,
    isDefault: option.isDefault,
    isActive: option.isActive,
    sortOrder: option.sortOrder,
  })),
});

const mapStoreProduct = (
  product: StoreProductRow,
): SpacePackageProductRecord => ({
  id: product.id,
  storeId: product.storeId,
  name: product.name,
  unit: product.unit,
  category: product.category,
  image: product.image,
  price: product.price,
  costPrice: product.costPrice,
  isActive: product.isActive,
  deletedAt: product.deletedAt,
  specGroups: (product.scanOrderingMenuProducts?.[0]?.specGroups ?? []).map(
    mapSpecGroup,
  ),
});

const queryStoreProducts = (
  db: SpacePackageDbClient,
  storeId: number,
  productIds: number[],
): Promise<StoreProductRow[]> =>
  productIds.length > 0
    ? db.product.findMany({
        where: { storeId, id: { in: productIds } },
        select: {
          id: true,
          storeId: true,
          name: true,
          unit: true,
          category: true,
          image: true,
          price: true,
          costPrice: true,
          stock: true,
          isActive: true,
          deletedAt: true,
          scanOrderingMenuProducts: {
            where: { deletedAt: null },
            orderBy: { id: 'asc' },
            take: 1,
            select: {
              specGroups: {
                orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
                select: {
                  id: true,
                  name: true,
                  selectionType: true,
                  minSelections: true,
                  maxSelections: true,
                  sortOrder: true,
                  isActive: true,
                  options: {
                    orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
                    select: {
                      id: true,
                      name: true,
                      extraPrice: true,
                      isDefault: true,
                      isActive: true,
                      sortOrder: true,
                    },
                  },
                },
              },
            },
          },
        },
      })
    : Promise.resolve([]);

const queryStoreCommissionServices = (
  db: SpacePackageDbClient,
  storeId: number,
  commissionIds: number[],
): Promise<StoreCommissionServiceRow[]> =>
  commissionIds.length > 0
    ? db.commissionService.findMany({
        where: { storeId, id: { in: commissionIds } },
      })
    : Promise.resolve([]);

const buildStoreData = (input: {
  products: StoreProductRow[];
  commissionServices: StoreCommissionServiceRow[];
  spaceTypes: StoreSpaceTypeRow[];
  spaces: StoreSpaceRow[];
  availableStock: Map<number, number>;
}): SpacePackageStoreData => ({
  products: new Map(
    input.products.map((product) => [product.id, mapStoreProduct(product)]),
  ),
  commissionServices: new Map<number, SpacePackageCommissionServiceRecord>(
    input.commissionServices.map((service) => [
      service.id,
      {
        id: service.id,
        storeId: service.storeId,
        name: service.name,
        enabled: service.enabled,
        deletedAt: service.deletedAt,
      },
    ]),
  ),
  spaceTypes: new Map<number, SpacePackageSpaceTypeRecord>(
    input.spaceTypes.map((type) => [
      type.id,
      { id: type.id, storeId: type.storeId, name: type.name },
    ]),
  ),
  spaces: input.spaces.map((space) => ({
    id: space.id,
    storeId: space.storeId,
    typeId: space.typeId,
  })),
  ...(input.availableStock.size > 0
    ? { availableStock: input.availableStock }
    : {}),
});

/** 一次性加载门店相关数据并组装为校验输入 */
export const loadSpacePackageStoreData = async (
  db: SpacePackageDbClient,
  storeId: number,
  lines: SpacePackageLineDraft[],
): Promise<SpacePackageStoreData> => {
  const productIds = collectLineIds(lines, (line) => line.productId);
  const commissionIds = collectLineIds(
    lines,
    (line) => line.commissionServiceId,
  );
  const [products, commissionServices, spaceTypes, spaces] = await Promise.all([
    queryStoreProducts(db, storeId, productIds),
    queryStoreCommissionServices(db, storeId, commissionIds),
    db.spaceType.findMany({ where: { storeId } }),
    db.space.findMany({
      where: { storeId, deletedAt: null },
      select: { id: true, storeId: true, typeId: true },
    }),
  ]);
  const availableStock =
    products.length > 0
      ? await resolveAvailableStockMap(db, storeId, products)
      : new Map<number, number>();
  return buildStoreData({
    products,
    commissionServices,
    spaceTypes,
    spaces,
    availableStock,
  });
};

const mapLineSpecCreate = (spec: NormalizedSpacePackageLineSpecSnapshot) => ({
  specOptionId: spec.specOptionId,
  specGroupNameSnapshot: spec.specGroupNameSnapshot,
  specOptionNameSnapshot: spec.specOptionNameSnapshot,
  extraPriceFen: spec.extraPriceFen,
  sortOrder: spec.sortOrder,
});

const mapVersionLineCreate = (line: NormalizedSpacePackageLineSnapshot) => ({
  kind: line.kind,
  lineKey: line.lineKey,
  productId: line.productId,
  productNameSnapshot: line.productNameSnapshot,
  unitSnapshot: line.unitSnapshot,
  categoryNameSnapshot: line.categoryNameSnapshot,
  imageUrlSnapshot: line.imageUrlSnapshot,
  specSignature: line.specSignature,
  quantityPerPack: line.quantityPerPack,
  basePriceFen: line.basePriceFen,
  specExtraAmountFen: line.specExtraAmountFen,
  unitPriceFen: line.unitPriceFen,
  unitCostFen: line.unitCostFen,
  serviceMinutes: line.serviceMinutes,
  commissionServiceId: line.commissionServiceId,
  commissionServiceNameSnapshot: line.commissionServiceNameSnapshot,
  lineAmountFen: line.lineAmountFen,
  sortOrder: line.sortOrder,
  ...(line.specs.length > 0
    ? { specs: { create: line.specs.map(mapLineSpecCreate) } }
    : {}),
});

const buildVersionCreateData = (params: CreateSpacePackageVersionParams) => {
  const snapshot = params.snapshot;
  return {
    productId: params.productId,
    version: params.version,
    usage: 'space' as const,
    packageName: params.packageName,
    rightsDescription: params.rightsDescription,
    personCount: params.personCount,
    validDays: params.validDays,
    originalAmountFen: snapshot.originalAmountFen,
    pricingBasis: params.pricingBasis,
    createdByStaffId: params.createdByStaffId,
    spacePolicy: snapshot.spacePolicy,
    spaceIncludedMinutes: snapshot.includedMinutes,
    spaceHourlyRateFen: snapshot.hourlyRateFen,
    spaceReferencePriceFen: snapshot.referenceSpacePriceFen,
    spaceUsageNotes: snapshot.usageNotes,
    spaceLines: { create: snapshot.lines.map(mapVersionLineCreate) },
    spaceTypes: {
      create: snapshot.applicableSpaceTypes.map((type, index) => ({
        spaceTypeId: type.spaceTypeId,
        spaceTypeNameSnapshot: type.spaceTypeNameSnapshot,
        sortOrder: index,
      })),
    },
  };
};

/** 在一个事务内写入不可变空间套餐版本及其行/适用空间类型快照 */
export const createSpacePackageVersionRecord = async (
  tx: Prisma.TransactionClient,
  params: CreateSpacePackageVersionParams,
): Promise<{ id: number; originalAmountFen: number }> => {
  const created = await tx.marketingProductPackageVersion.create({
    data: buildVersionCreateData(params),
    select: { id: true },
  });
  return {
    id: created.id,
    originalAmountFen: params.snapshot.originalAmountFen,
  };
};

/** 读取空间套餐版本行（供版本快照映射与其他模块复用） */
export const findSpacePackageVersionRecord = (
  db: SpacePackageDbClient,
  productId: number,
  version: number,
): Promise<MarketingSpacePackageVersionRecord | null> =>
  db.marketingProductPackageVersion.findFirst({
    where: { productId, version, usage: 'space' },
    include: MARKETING_SPACE_PACKAGE_VERSION_INCLUDE,
  });
