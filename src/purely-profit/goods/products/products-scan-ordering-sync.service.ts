import {
  BadRequestException,
  ConflictException,
  Injectable,
} from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { RedisService } from '../../../redis/redis.service';
import {
  buildClubMenuPattern,
  buildClubMenuVersionCacheKey,
} from '../../../redis/keys/club-cache-keys';
import type { Prisma } from '@prisma/client';
import type { ProductSpecGroupDto } from './dto/product.dto';
import type { ProductScalarRecord } from './products.types';
import { validateProductSpecificationGroups } from './products-scan-ordering-spec.shared';
import { syncSpecificationsWithClient } from './products-scan-ordering-spec-sync';
import {
  findMenuProduct,
  resolveMenuCategory,
  type ScanOrderingDbClient,
} from './products-scan-ordering-host';
import { isMenuProductReferenced } from '../../marketing/marketing-package-reference.utils';

/** 规格增量同步事务上限：一次编辑最多 5 组 × 20 选项，逐条写需要留足余量 */
const SPEC_SYNC_TRANSACTION_TIMEOUT_MS = 15_000;

/**
 * 商品 ↔ 扫码菜单商品的同步编排层。
 *
 * 规格写入细节在 `products-scan-ordering-spec-sync.ts`，宿主/分类读写在
 * `products-scan-ordering-host.ts`，本层只负责事务边界、缓存失效与上架状态切换。
 */
@Injectable()
export class ProductsScanOrderingSyncService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redisService: RedisService,
  ) {}

  validateSpecificationGroups(groups: ProductSpecGroupDto[]): void {
    validateProductSpecificationGroups(groups);
  }

  /**
   * 同步规格组，返回规格是否真的被重建。
   *
   * 返回值供调用方判断要不要重查商品：create/update 的返回值里已经带上规格快照，
   * 只有真的重建过规格才需要再查一次，未变更时省掉一次带三层嵌套的重查。
   */
  async syncSpecifications(
    storeId: number,
    productId: number,
    groups: ProductSpecGroupDto[],
    tx?: Prisma.TransactionClient,
  ): Promise<boolean> {
    // 调用方已开事务（商品编辑要求「商品 + 规格 + 菜单」原子提交）时，
    // 缓存失效必须由调用方在提交后执行：事务内清缓存会在回滚后留下脏读窗口。
    if (tx) {
      return syncSpecificationsWithClient(tx, storeId, productId, groups);
    }
    // 空规格快速路径：没有宿主的商品（含非餐饮门店的常规编辑）不写库、不开事务，
    // 避免「每次编辑不配规格的商品都白开一个事务」。
    const prefetchedMenuProduct =
      groups.length === 0
        ? await findMenuProduct(this.prisma, storeId, productId)
        : undefined;
    if (groups.length === 0 && !prefetchedMenuProduct) return false;
    const changed = await this.prisma.$transaction(
      (client) =>
        syncSpecificationsWithClient(
          client,
          storeId,
          productId,
          groups,
          prefetchedMenuProduct,
        ),
      { timeout: SPEC_SYNC_TRANSACTION_TIMEOUT_MS },
    );
    if (changed) await this.invalidateCache(storeId);
    return changed;
  }

  /** 上架只依赖商品标量快照；完整规格由菜单商品自身承载，这里无需读取 */
  async enable(
    product: ProductScalarRecord,
    categoryId?: number,
  ): Promise<void> {
    // 「查已有宿主」与「解析分类」互不依赖，并行后少一次串行往返
    const [existing, resolvedCategoryId] = await Promise.all([
      findMenuProduct(this.prisma, product.storeId, product.id),
      this.resolveMenuCategoryId(product, categoryId),
    ]);

    if (existing) {
      await this.prisma.scanOrderingMenuProduct.update({
        where: { id: existing.id },
        data: {
          isActive: true,
          deletedAt: null,
          categoryId: resolvedCategoryId,
          name: product.name,
          basePrice: product.price,
        },
      });
      return;
    }

    await this.createEnabledMenuProduct(product, resolvedCategoryId);
  }

  private async resolveMenuCategoryId(
    product: ProductScalarRecord,
    categoryId?: number,
  ): Promise<number> {
    if (categoryId !== undefined) return categoryId;
    const resolved = await this.resolveCategory(
      product.storeId,
      product.category,
    );
    return resolved.id;
  }

  private async createEnabledMenuProduct(
    product: ProductScalarRecord,
    categoryId: number,
  ): Promise<void> {
    // 分类存在性校验与同名冲突查询互不依赖，并行后少一次串行往返
    const [category, conflict] = await Promise.all([
      this.prisma.scanOrderingMenuCategory.findFirst({
        where: {
          id: categoryId,
          storeId: product.storeId,
          deletedAt: null,
        },
      }),
      this.prisma.scanOrderingMenuProduct.findFirst({
        where: {
          storeId: product.storeId,
          name: product.name,
          deletedAt: null,
        },
        select: { id: true, productId: true },
      }),
    ]);

    if (!category) throw new BadRequestException('扫码菜单分类不存在');
    if (conflict && conflict.productId !== product.id)
      throw new ConflictException('同一门店的扫码菜单商品名称不能重复');

    if (conflict) {
      await this.prisma.scanOrderingMenuProduct.update({
        where: { id: conflict.id },
        data: {
          productId: product.id,
          categoryId,
          imageUrl: product.image,
          basePrice: product.price,
          isActive: true,
        },
      });
      return;
    }

    await this.prisma.scanOrderingMenuProduct.create({
      data: {
        storeId: product.storeId,
        productId: product.id,
        categoryId,
        name: product.name,
        imageUrl: product.image,
        basePrice: product.price,
        isActive: true,
      },
    });
  }

  async disable(storeId: number, productId: number): Promise<void> {
    await this.prisma.scanOrderingMenuProduct.updateMany({
      where: { storeId, productId, deletedAt: null },
      data: { isActive: false },
    });
  }

  /** 商品删除前保护：仍被固定套餐模板或未履约券引用的菜单宿主不允许清理 */
  async assertProductCanBeRemoved(
    storeId: number,
    productId: number,
  ): Promise<void> {
    const hosts = await this.prisma.scanOrderingMenuProduct.findMany({
      where: { storeId, productId, deletedAt: null },
      select: { id: true },
    });
    for (const host of hosts) {
      if (await isMenuProductReferenced(this.prisma, host.id)) {
        throw new ConflictException(
          '该商品已被团购套餐或未履约团购券引用，无法删除',
        );
      }
    }
  }

  async cleanup(storeId: number, productId: number): Promise<void> {
    try {
      await this.prisma.scanOrderingMenuProduct.updateMany({
        where: { storeId, productId, deletedAt: null },
        data: { isActive: false, deletedAt: new Date() },
      });
      await this.invalidateCache(storeId);
    } catch {
      return;
    }
  }

  async syncProduct(
    storeId: number,
    productId: number,
    updates: {
      name?: string;
      categoryId?: number;
      basePrice?: number;
      imageUrl?: string | null;
    },
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    if (Object.keys(updates).length === 0) return;
    // 事务内同步：写失败必须冒泡让整个事务回滚，不能像独立调用那样吞掉，
    // 否则「商品已改、菜单仍旧」的半成功会以成功响应返回给商家。
    if (tx) {
      await tx.scanOrderingMenuProduct.updateMany({
        where: { storeId, productId, deletedAt: null },
        data: updates,
      });
      return;
    }
    try {
      await this.prisma.scanOrderingMenuProduct.updateMany({
        where: { storeId, productId, deletedAt: null },
        data: updates,
      });
      await this.invalidateCache(storeId);
    } catch {
      return;
    }
  }

  /** 解析（必要时创建）扫码菜单分类，事务内外共用 */
  async resolveCategory(
    storeId: number,
    name: string,
    client: ScanOrderingDbClient = this.prisma,
  ): Promise<{ id: number }> {
    return resolveMenuCategory(client, storeId, name);
  }

  /**
   * 失效扫码菜单缓存：商家端与顾客端两份都要清。
   *
   * - 商家端 `scanordering:menu:{storeId}`（固定 key，300s）
   * - 顾客端 `club:menu:store:{storeId}:v:{menuVersion}`（30s）——key 带内容哈希，
   *   写侧拿不到当前 hash，只能按 pattern 删，否则改价/改库存后 C 端菜单要等 TTL 才更新。
   * - 顾客端菜单版本缓存 `club:menu-version:store:{storeId}`（10s）——版本被缓存后，
   *   不主动删除会导致改价/改库存最长延后一个版本 TTL 才被 C 端发现。
   */
  async invalidateCache(storeId: number): Promise<void> {
    try {
      await this.redisService.del(`scanordering:menu:${storeId}`);
      await this.redisService.delByPattern(buildClubMenuPattern(storeId));
      await this.redisService.del(buildClubMenuVersionCacheKey(storeId));
    } catch {
      return;
    }
  }
}
