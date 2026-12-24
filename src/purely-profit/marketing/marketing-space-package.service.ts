// 非餐饮空间套餐服务：按门店数据校验/规范化/报价、不可变版本落库、上架可履约复检与配置可选项
import { BadRequestException, Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { AuthenticatedUser } from '../auth/strategies/jwt.strategy';
import { PrismaService } from '../../prisma/prisma.service';
import type {
  MarketingProductSpacePackageInputDto,
  SpacePackageOptionsQueryDto,
  SpacePackageOptionsResponseDto,
  SpacePackageQuoteResponseDto,
} from './dto/marketing-product-space-package.dto';
import { MarketingSharedService } from './marketing-shared.service';
import { MARKETING_SPACE_PACKAGE_MAX_TOTAL_QUANTITY } from './marketing-space-package.constants';
import {
  mapSpacePackageSnapshotToDto,
  mapVersionRecordToSnapshot,
  type MarketingSpacePackageVersionRecord,
} from './marketing-space-package.mapper';
import { loadSpacePackageOptions } from './marketing-space-package.options';
import {
  createSpacePackageVersionRecord,
  findSpacePackageVersionRecord,
  loadSpacePackageStoreData,
  type CreateSpacePackageVersionParams,
  type SpacePackageDbClient,
} from './marketing-space-package.repository';
import {
  assertSpacePackagePriceWithinOriginal,
  buildSpacePackageSnapshot,
  normalizeSpacePackageDto,
  toSpacePackageDrafts,
  type NormalizedSpacePackageSnapshot,
} from './marketing-space-package.validator';

export type {
  CreateSpacePackageVersionParams,
  SpacePackageDbClient,
} from './marketing-space-package.repository';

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
    const store = await loadSpacePackageStoreData(db, storeId, lines);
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
    const record = await findSpacePackageVersionRecord(db, productId, version);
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

  /** 以当前门店数据复检已有空间套餐快照（商品启停/提成服务存在/可用空间/售价上限）；允许保留历史已停用提成服务关联 */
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
    const store = await loadSpacePackageStoreData(db, storeId, drafts.lines);
    buildSpacePackageSnapshot({
      storeId,
      policy: drafts.policy,
      lines: drafts.lines,
      store,
      requireActiveProducts: true,
      allowInactiveCommissionServices: true,
    });
  }

  /** 在一个事务内写入不可变空间套餐版本及其行/适用空间类型快照 */
  async createVersion(
    tx: Prisma.TransactionClient,
    params: CreateSpacePackageVersionParams,
  ): Promise<{ id: number; originalAmountFen: number }> {
    return createSpacePackageVersionRecord(tx, params);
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
    return loadSpacePackageOptions(this.prisma, storeId, query);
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

  /** 供其他模块复用：读取版本行并映射为快照（带上版本 ID 等信息） */
  async loadVersionRecord(
    db: SpacePackageDbClient,
    productId: number,
    version: number,
  ): Promise<MarketingSpacePackageVersionRecord | null> {
    return findSpacePackageVersionRecord(db, productId, version);
  }
}
