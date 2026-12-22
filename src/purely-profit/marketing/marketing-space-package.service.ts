// 非餐饮空间套餐服务：按门店数据校验/规范化/报价、不可变版本落库、上架可履约复检与配置可选项
import { BadRequestException, Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { AuthenticatedUser } from '../auth/strategies/jwt.strategy';
import { PrismaService } from '../../prisma/prisma.service';
import { Money } from '../../shared/money.utils';
import type { MarketingProductSpacePackageInputDto } from './dto/marketing-product-space-package.dto';
import type {
  SpacePackageOptionsQueryDto,
  SpacePackageOptionsResponseDto,
  SpacePackageQuoteResponseDto,
} from './dto/marketing-product-space-package.dto';
import { MarketingSharedService } from './marketing-shared.service';
import { MARKETING_SPACE_PACKAGE_MAX_TOTAL_QUANTITY } from './marketing-space-package.constants';
import {
  MARKETING_SPACE_PACKAGE_VERSION_INCLUDE,
  mapSpacePackageSnapshotToDto,
  mapVersionRecordToSnapshot,
  type MarketingSpacePackageVersionRecord,
} from './marketing-space-package.mapper';
import {
  assertSpacePackagePriceWithinOriginal,
  buildSpacePackageSnapshot,
  normalizeSpacePackageDto,
  toSpacePackageDrafts,
  type NormalizedSpacePackageSnapshot,
  type SpacePackageCommissionServiceRecord,
  type SpacePackageLineDraft,
  type SpacePackageProductRecord,
  type SpacePackageSpaceRecord,
  type SpacePackageSpaceTypeRecord,
  type SpacePackageStoreData,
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

@Injectable()
export class MarketingSpacePackageService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly marketingSharedService: MarketingSharedService,
  ) {}

  /** 校验入参并按当前门店数据生成快照（保存模板用） */
  async resolveForSave(
    db: SpacePackageDbClient,
    storeId: number,
    raw: MarketingProductSpacePackageInputDto,
  ): Promise<NormalizedSpacePackageSnapshot> {
    const { policy, lines } = normalizeSpacePackageDto(raw);
    const store = await this.loadStoreData(db, storeId, lines);
    return buildSpacePackageSnapshot({
      storeId,
      policy,
      lines,
      store,
      requireActiveProducts: true,
    });
  }

  /** 读取当前版本的空间套餐快照（版本缺失/非空间套餐返回 null，由调用方决定报错） */
  async loadCurrentVersionSnapshot(
    db: SpacePackageDbClient,
    productId: number,
    version: number,
  ): Promise<NormalizedSpacePackageSnapshot | null> {
    if (!Number.isInteger(version) || version <= 0) return null;
    const record = await db.marketingProductPackageVersion.findFirst({
      where: { productId, version, usage: 'space' },
      include: MARKETING_SPACE_PACKAGE_VERSION_INCLUDE,
    });
    return record ? mapVersionRecordToSnapshot(record) : null;
  }

  /** 上架前复检：当前版本存在、可履约、售价不高于参考原价合计 */
  async assertListable(
    db: SpacePackageDbClient,
    storeId: number,
    productId: number,
    version: number,
    priceFen: number,
  ): Promise<void> {
    const snapshot = await this.loadCurrentVersionSnapshot(
      db,
      productId,
      version,
    );
    if (!snapshot || snapshot.lines.length === 0) {
      throw new BadRequestException(
        '团购套餐版本缺失或套餐内容为空，不能上架，请重新配置并保存',
      );
    }
    await this.assertSnapshotFeasible(db, storeId, snapshot, priceFen);
  }

  /** 以当前门店数据复检一份空间套餐快照（商品启停/提成服务存在/可用空间/售价上限） */
  async assertSnapshotFeasible(
    db: SpacePackageDbClient,
    storeId: number,
    snapshot: NormalizedSpacePackageSnapshot,
    priceFen: number,
  ): Promise<void> {
    assertSpacePackagePriceWithinOriginal(
      priceFen,
      snapshot.originalAmountFen,
      '套餐售价不得高于每份参考原价合计，请先调整套餐或售价',
    );
    const drafts = toSpacePackageDrafts(snapshot);
    const store = await this.loadStoreData(db, storeId, drafts.lines);
    buildSpacePackageSnapshot({
      storeId,
      policy: drafts.policy,
      lines: drafts.lines,
      store,
      requireActiveProducts: true,
    });
  }

  /** 在一个事务内写入不可变空间套餐版本及其行/适用空间类型快照 */
  async createVersion(
    tx: Prisma.TransactionClient,
    params: CreateSpacePackageVersionParams,
  ): Promise<{ id: number; originalAmountFen: number }> {
    const snapshot = params.snapshot;
    const created = await tx.marketingProductPackageVersion.create({
      data: {
        productId: params.productId,
        version: params.version,
        usage: 'space',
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
        spaceLines: {
          create: snapshot.lines.map((line) => ({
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
              ? {
                  specs: {
                    create: line.specs.map((spec) => ({
                      specOptionId: spec.specOptionId,
                      specGroupNameSnapshot: spec.specGroupNameSnapshot,
                      specOptionNameSnapshot: spec.specOptionNameSnapshot,
                      extraPriceFen: spec.extraPriceFen,
                      sortOrder: spec.sortOrder,
                    })),
                  },
                }
              : {}),
          })),
        },
        spaceTypes: {
          create: snapshot.applicableSpaceTypes.map((type, index) => ({
            spaceTypeId: type.spaceTypeId,
            spaceTypeNameSnapshot: type.spaceTypeNameSnapshot,
            sortOrder: index,
          })),
        },
      },
      select: { id: true },
    });
    return { id: created.id, originalAmountFen: snapshot.originalAmountFen };
  }

  /** 构建定价依据快照（JSON 仅作审计追溯展示） */
  buildPricingBasis(input: {
    priceFen: number;
    originalPriceFen: number | null;
    costPriceFen: number | null;
    snapshot: NormalizedSpacePackageSnapshot;
    validDays: number;
    personCount: number | null;
  }): Prisma.InputJsonValue {
    return {
      priceFen: input.priceFen,
      originalPriceFen: input.originalPriceFen,
      costPriceFen: input.costPriceFen,
      usage: 'space',
      validDays: input.validDays,
      personCount: input.personCount,
      packageOriginalAmountFen: input.snapshot.originalAmountFen,
      spacePolicy: input.snapshot.spacePolicy,
      spaceIncludedMinutes: input.snapshot.includedMinutes,
      spaceHourlyRateFen: input.snapshot.hourlyRateFen,
      spaceReferencePriceFen: input.snapshot.referenceSpacePriceFen,
      pricingSource: 'marketing_product_space_package_version',
    } as Prisma.InputJsonValue;
  }

  /** 只读套餐报价：按当前门店数据校验并返回规范化结果（不写库） */
  async quote(
    user: AuthenticatedUser,
    storeIdInput: number | undefined,
    dto: MarketingProductSpacePackageInputDto,
  ): Promise<SpacePackageQuoteResponseDto> {
    const storeId = await this.resolveStoreIdForRead(user, storeIdInput);
    const snapshot = await this.resolveForSave(this.prisma, storeId, dto);
    return {
      spacePackage: mapSpacePackageSnapshotToDto(snapshot),
      originalAmountFen: snapshot.originalAmountFen,
      spaceReferencePriceFen: snapshot.referenceSpacePriceFen,
      maxTotalQuantity: MARKETING_SPACE_PACKAGE_MAX_TOTAL_QUANTITY,
    };
  }

  /** 配置可选项：本店可售商品（服务端搜索/游标分页 + 规格组）、提成服务配置、空间类型与可用空间提示 */
  async getOptions(
    user: AuthenticatedUser,
    storeIdInput: number | undefined,
    query: SpacePackageOptionsQueryDto = {},
  ): Promise<SpacePackageOptionsResponseDto> {
    const storeId = await this.resolveStoreIdForRead(user, storeIdInput);
    const keyword = query.keyword?.trim();
    const categoryName = query.categoryName?.trim();
    const limit = Math.min(200, Math.max(1, Math.trunc(query.limit ?? 100)));
    const productWhere: Prisma.ProductWhereInput = {
      storeId,
      deletedAt: null,
      isActive: true,
      ...(categoryName ? { category: categoryName } : {}),
      ...(keyword
        ? {
            OR: [
              { name: { contains: keyword, mode: 'insensitive' as const } },
              { code: { contains: keyword, mode: 'insensitive' as const } },
            ],
          }
        : {}),
    };
    const [productRows, commissionServices, spaceTypes, spaces] =
      await Promise.all([
        this.prisma.product.findMany({
          where: productWhere,
          select: {
            id: true,
            name: true,
            category: true,
            unit: true,
            image: true,
            price: true,
            stock: true,
            scanOrderingMenuProducts: {
              where: { deletedAt: null },
              orderBy: { id: 'asc' },
              take: 1,
              select: {
                specGroups: {
                  where: { isActive: true },
                  orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
                  select: {
                    id: true,
                    name: true,
                    selectionType: true,
                    minSelections: true,
                    maxSelections: true,
                    sortOrder: true,
                    options: {
                      where: { isActive: true },
                      orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
                      select: {
                        id: true,
                        name: true,
                        extraPrice: true,
                        isDefault: true,
                        isActive: true,
                      },
                    },
                  },
                },
              },
            },
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: limit + 1,
          ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
        }),
        this.prisma.commissionService.findMany({
          where: { storeId, deletedAt: null },
          select: { id: true, name: true },
          orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
        }),
        this.prisma.spaceType.findMany({
          where: { storeId },
          select: { id: true, name: true },
          orderBy: [{ id: 'asc' }],
        }),
        this.prisma.space.findMany({
          where: { storeId, deletedAt: null },
          select: { id: true, typeId: true },
        }),
      ]);
    const hasMore = productRows.length > limit;
    const products = hasMore ? productRows.slice(0, limit) : productRows;
    const spaceCountByType = new Map<number, number>();
    for (const space of spaces) {
      spaceCountByType.set(
        space.typeId,
        (spaceCountByType.get(space.typeId) ?? 0) + 1,
      );
    }
    const hasAvailableSpace = spaces.length > 0;
    return {
      products: products.map((product) => ({
        id: String(product.id),
        name: product.name,
        categoryName: product.category,
        unit: product.unit,
        ...(product.image ? { image: product.image } : {}),
        priceFen: product.price,
        stock: product.stock,
        specGroups: (
          product.scanOrderingMenuProducts?.[0]?.specGroups ?? []
        ).map((group) => ({
          id: String(group.id),
          name: group.name,
          selectMode:
            group.selectionType === 'multiple'
              ? ('multi' as const)
              : ('single' as const),
          minSelect: group.minSelections,
          maxSelect: group.maxSelections,
          sort: group.sortOrder,
          options: group.options.map((option) => ({
            id: String(option.id),
            name: option.name,
            priceDelta: Money.fromDbCents(option.extraPrice).toOutputYuan(),
            isDefault: option.isDefault,
            isActive: option.isActive,
          })),
        })),
      })),
      commissionServices: commissionServices.map((service) => ({
        id: String(service.id),
        name: service.name,
      })),
      spaceTypes: spaceTypes.map((type) => ({
        id: String(type.id),
        name: type.name,
        spaceCount: spaceCountByType.get(type.id) ?? 0,
      })),
      hasAvailableSpace,
      ...(hasAvailableSpace
        ? {}
        : {
            unavailableReason:
              '当前门店尚未配置可用空间，请先在空间管理中添加空间，再配置并上架团购套餐',
          }),
      nextCursor: hasMore ? String(products[products.length - 1].id) : null,
    };
  }

  /** 读取类接口的门店解析：优先会员管理门店，其次 query/body 指定门店 */
  private async resolveStoreIdForRead(
    user: AuthenticatedUser,
    storeIdInput: number | undefined,
  ): Promise<number> {
    const resolved =
      await this.marketingSharedService.resolveMembershipManagedStoreId(
        user,
        storeIdInput,
      );
    if (!resolved) {
      throw new BadRequestException('无法确定当前门店，请刷新后重试');
    }
    return resolved;
  }

  /** 一次性加载门店相关数据并组装为校验输入 */
  private async loadStoreData(
    db: SpacePackageDbClient,
    storeId: number,
    lines: SpacePackageLineDraft[],
  ): Promise<SpacePackageStoreData> {
    const productIds = Array.from(
      new Set(
        lines
          .map((line) => line.productId)
          .filter((id): id is number => id !== null),
      ),
    );
    const commissionIds = Array.from(
      new Set(
        lines
          .map((line) => line.commissionServiceId)
          .filter((id): id is number => id !== null),
      ),
    );
    const [products, commissionServices, spaceTypes, spaces] =
      await Promise.all([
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
          : Promise.resolve([]),
        commissionIds.length > 0
          ? db.commissionService.findMany({
              where: { storeId, id: { in: commissionIds } },
            })
          : Promise.resolve([]),
        db.spaceType.findMany({ where: { storeId } }),
        db.space.findMany({
          where: { storeId, deletedAt: null },
          select: { id: true, storeId: true, typeId: true },
        }),
      ]);
    const productMap = new Map<number, SpacePackageProductRecord>(
      products.map((product) => [
        product.id,
        {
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
          specGroups: (
            product.scanOrderingMenuProducts?.[0]?.specGroups ?? []
          ).map((group) => ({
            id: group.id,
            name: group.name,
            selectionType:
              group.selectionType === 'multiple' ? 'multiple' : 'single',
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
          })),
        },
      ]),
    );
    const commissionMap = new Map<number, SpacePackageCommissionServiceRecord>(
      commissionServices.map((service) => [
        service.id,
        {
          id: service.id,
          storeId: service.storeId,
          name: service.name,
          enabled: service.enabled,
          deletedAt: service.deletedAt,
        },
      ]),
    );
    const typeMap = new Map<number, SpacePackageSpaceTypeRecord>(
      spaceTypes.map((type) => [
        type.id,
        { id: type.id, storeId: type.storeId, name: type.name },
      ]),
    );
    const spaceRecords: SpacePackageSpaceRecord[] = spaces.map((space) => ({
      id: space.id,
      storeId: space.storeId,
      typeId: space.typeId,
    }));
    const data: SpacePackageStoreData = {
      products: productMap,
      commissionServices: commissionMap,
      spaceTypes: typeMap,
      spaces: spaceRecords,
    };
    return data;
  }

  /** 供其他模块复用：读取版本行并映射为快照（带上版本 ID 等信息） */
  async loadVersionRecord(
    db: SpacePackageDbClient,
    productId: number,
    version: number,
  ): Promise<MarketingSpacePackageVersionRecord | null> {
    return db.marketingProductPackageVersion.findFirst({
      where: { productId, version, usage: 'space' },
      include: MARKETING_SPACE_PACKAGE_VERSION_INCLUDE,
    });
  }
}
