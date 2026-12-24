// 非餐饮空间商品写编排：普通团购券保持原链路；新增空间套餐（版本化快照、不可原地互转、并发写保护）
import {
  BadRequestException,
  ConflictException,
  Injectable,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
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
import type { MarketingProductRow } from './marketing.types';
import { assertOriginalPriceNotLessThanPrice } from './marketing-products.billing';
import { resolveCreatedByStaffId } from './marketing-products-catering.helpers';
import { assertSpacePackagePriceWithinOriginal } from './marketing-space-package.validator';
import {
  resolveSpaceEffectiveFields,
  readRawSpacePackage,
} from './marketing-products-space.helpers';
import {
  convertVoucherToSpacePackageInTransaction,
  createSpaceProductInTransaction,
  updateSpaceProductInTransaction,
} from './marketing-products-space.persistence';
import { convertSpacePackageToVoucherRow } from './marketing-products-space.voucher';
import { throwOnProductWriteError } from './marketing-products.errors';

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

  /** 上架前校验：空间套餐需开关开启且当前版本可履约；普通券维持原行为 */
  async assertSpaceProductListable(
    product: MarketingProductRow,
    nextPriceFen?: number,
  ): Promise<void> {
    if (product.packageKind !== 'space_fixed') return;
    this.assertSpacePackageEnabled();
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
      const created = await createSpaceProductInTransaction(
        this.prisma,
        this.spacePackageService,
        { storeId, dto, snapshot, createdByStaffId },
      );
      return mapProductRow(created);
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
    if (readRawSpacePackage(dto) === null) {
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
    try {
      const updated = await updateSpaceProductInTransaction(
        this.prisma,
        this.spacePackageService,
        { product, dto, effective, currentSnapshot, createdByStaffId },
      );
      return mapProductRow(updated);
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
      const updated = await convertVoucherToSpacePackageInTransaction(
        this.prisma,
        this.spacePackageService,
        { product, dto, effective, createdByStaffId },
      );
      return mapProductRow(updated);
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
    try {
      const updated = await convertSpacePackageToVoucherRow(
        this.prisma,
        product,
        dto,
      );
      return mapProductRow(updated);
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

  private assertSpacePackageEnabled(): void {
    const enabled = this.configService.get<boolean>('spacePackage.enabled');
    if (enabled === false) {
      throw new BadRequestException(
        '空间团购套餐功能已暂停新建与销售，已售团购券仍可正常查询、开台、结账与退款',
      );
    }
  }
}
