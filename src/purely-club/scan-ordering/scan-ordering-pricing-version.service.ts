import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { PrismaService } from '../../prisma/prisma.service';

/**
 * 扫码点餐定价版本计算服务。
 *
 * 职责：
 * - 为预览和创建订单提供稳定的 `pricingVersion`；
 * - 输入包含购物车行版本、商品版本/价格/状态、规格组版本、规格项版本/价格/状态、
 *   营销版本（传 storeId 时取当前生效定价活动快照哈希，否则为 null）、优惠券状态（空值）、服务费/税费规则版本（空值）；
 * - 将规范化后的稳定 JSON 做 SHA-256；
 * - 预览与创建订单必须使用同一服务计算版本；
 * - 创建订单必须拒绝过期 `pricingVersion`。
 *
 * 设计约束：
 * - 不得使用"数量 + 单价"的简单数值相加作为购物车版本；
 * - 必须覆盖商品启用/停售、价格变更、版本变更、规格组/规格项变更等场景；
 * - 无任何变更时，同一购物车预览版本稳定一致。
 */
/** 参与定价版本计算的购物车行（Prisma 查询结果的结构子集）。 */
export interface PricingVersionCartItemSource {
  id: number;
  version: number;
  quantity: number;
  menuProductId: number;
  specs: Array<{ specOptionId: number }>;
}

/** 参与定价版本计算的规格项（Prisma 查询结果的结构子集）。 */
export interface PricingVersionSpecOptionSource {
  id: number;
  version: number;
  extraPrice: number;
  isActive: boolean;
  stockQuantity: number | null;
}

/** 参与定价版本计算的规格组（Prisma 查询结果的结构子集）。 */
export interface PricingVersionSpecGroupSource {
  id: number;
  version: number;
  selectionType: string;
  minSelections: number;
  maxSelections: number | null;
  isActive: boolean;
  options: PricingVersionSpecOptionSource[];
}

/** 参与定价版本计算的菜单商品（Prisma 查询结果的结构子集）。 */
export interface PricingVersionProductSource {
  id: number;
  version: number;
  basePrice: number;
  isActive: boolean;
  stockMode: string;
  stockQuantity: number | null;
  specGroups: PricingVersionSpecGroupSource[];
}

/**
 * 调用方已加载的定价快照。
 *
 * preview / create 都会先跑一次 priceCart（购物车行 + 商品 + 规格），
 * 再由本服务重算一遍同样的行与商品。传入快照可复用前者的数据，
 * 省掉 2 次查询；不传时行为与原来完全一致。
 */
export interface PricingVersionSnapshot {
  cartItems: PricingVersionCartItemSource[];
  products: PricingVersionProductSource[];
}

@Injectable()
export class ScanOrderingPricingVersionService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * 为当前购物车会话计算稳定的定价版本哈希。
   *
   * 收集的维度：
   * 1. 会话 ID
   * 2. 购物车行：id / version / quantity
   * 3. 商品：id / version / basePrice / isActive
   * 4. 规格组：id / version / 选择规则
   * 5. 规格项：id / version / extraPrice / isActive / stockQuantity
   * 6. 营销版本：传入 storeId 时为当前生效定价活动快照哈希（未传时为 null）
   * 7. 优惠券状态：null（当前无优惠券）
   * 8. 服务费规则：null
   * 9. 税费规则：null
   *
   * @param snapshot 调用方（priceCart）已加载的购物车行与商品；缺省时自行加载。
   *   规格项始终由本服务按「购物车行实际选中的规格」单独查询——该集合与商品
   *   的规格组结构无关，复用商品数据会改变 hash 输入。
   */
  async computePricingVersion(
    sessionId: number,
    snapshot?: PricingVersionSnapshot,
    storeId?: number,
  ): Promise<string> {
    const { cartItems, products } =
      snapshot ?? (await this.loadSnapshot(sessionId));

    if (cartItems.length === 0) {
      return this.hashStableJson({
        sessionId,
        cartItems: [],
        products: [],
        specOptions: [],
      });
    }

    // 传入 storeId 时把「当前生效的定价活动」纳入版本哈希（预览与建单均传），
    // 使商家改活动价、启停/新建活动或活动跨过 startAt/endAt 边界时版本随之变化，
    // 建单事务消费购物车之前即可拦下旧报价；未传 storeId（纯单测直调）保持 null 原口径。
    const marketingVersion =
      storeId !== undefined
        ? await this.resolveMarketingVersion(storeId)
        : null;

    const specOptionIds = new Set<number>();
    for (const item of cartItems) {
      for (const spec of item.specs) {
        specOptionIds.add(spec.specOptionId);
      }
    }
    const specOptions =
      specOptionIds.size > 0
        ? await this.prisma.scanOrderingSpecOption.findMany({
            where: { id: { in: [...specOptionIds] } },
            select: {
              id: true,
              version: true,
              extraPrice: true,
              isActive: true,
              stockQuantity: true,
            },
          })
        : [];

    const stablePayload = {
      sessionId,
      cartItems: cartItems.map((item) => ({
        id: item.id,
        version: item.version,
        quantity: item.quantity,
        productId: item.menuProductId,
        specOptionIds: item.specs
          .map((s) => s.specOptionId)
          .sort((a, b) => a - b),
      })),
      products: products
        .map((p) => ({
          id: p.id,
          version: p.version,
          basePrice: p.basePrice,
          isActive: p.isActive,
          stockMode: p.stockMode,
          stockQuantity: p.stockQuantity,
          specGroups: p.specGroups
            .map((g) => ({
              id: g.id,
              version: g.version,
              selectionType: g.selectionType,
              minSelections: g.minSelections,
              maxSelections: g.maxSelections,
              isActive: g.isActive,
              options: g.options
                .map((o) => ({
                  id: o.id,
                  version: o.version,
                  extraPrice: o.extraPrice,
                  isActive: o.isActive,
                  stockQuantity: o.stockQuantity,
                }))
                .sort((a, b) => a.id - b.id),
            }))
            .sort((a, b) => a.id - b.id),
        }))
        .sort((a, b) => a.id - b.id),
      specOptions: specOptions
        .map((o) => ({
          id: o.id,
          version: o.version,
          extraPrice: o.extraPrice,
          isActive: o.isActive,
          stockQuantity: o.stockQuantity,
        }))
        .sort((a, b) => a.id - b.id),
      marketingVersion,
      couponVersion: null,
      serviceFeeVersion: null,
      taxVersion: null,
    };

    return this.hashStableJson(stablePayload);
  }

  /**
   * 当前生效的定价活动（折扣 / 折扣日 / 首单折扣 / 满减）快照哈希。
   *
   * 不直接回源营销活动表查时间过滤，而是按 now 过滤生效窗口并按 id 升序取数，
   * 哈希输入只包含过滤后的活动 {id, type, params}（不含 now 本身），因此：
   * - 同一活动集合在任意时刻计算结果一致（不会因时间戳推进误触发版本变化）；
   * - 活动参数被改、启停切换、新建/删除活动、跨过 startAt 生效或 endAt 失效边界时结果立即变化；
   * - 直读 DB 不依赖活动缓存 TTL，保证建单前拿到的永远是最新生效规则。
   */
  private async resolveMarketingVersion(storeId: number): Promise<string> {
    const now = new Date();
    const promotions = await this.prisma.marketingPromotion.findMany({
      where: {
        storeId,
        enabled: true,
        type: {
          in: ['discount', 'discount_day', 'first_order_discount', 'reduce'],
        },
        startAt: { lte: now },
        endAt: { gte: now },
      },
      orderBy: { id: 'asc' },
      select: { id: true, type: true, params: true },
    });
    return createHash('sha256')
      .update(JSON.stringify(promotions))
      .digest('hex');
  }

  /**
   * 自行加载购物车行与商品（调用方未提供快照时）。
   *
   * 与 priceCart 的取数口径保持一致：购物车行按 id 升序（hash 输入里
   * cartItems 不做排序，行序必须稳定），商品只过滤 deletedAt，规格组只过
   * 滤 isActive，规格项**不过滤** isActive（失效但仍在用规格的旧行也要进 hash）。
   */
  private async loadSnapshot(
    sessionId: number,
  ): Promise<PricingVersionSnapshot> {
    const cartItems = await this.prisma.scanOrderingCartItem.findMany({
      where: { sessionId, status: 'active', deletedAt: null },
      select: {
        id: true,
        version: true,
        quantity: true,
        menuProductId: true,
        specs: { select: { specOptionId: true } },
      },
      orderBy: { id: 'asc' },
    });
    if (cartItems.length === 0) return { cartItems, products: [] };

    const productIds = [
      ...new Set(cartItems.map((item) => item.menuProductId)),
    ];
    const products = await this.prisma.scanOrderingMenuProduct.findMany({
      where: { id: { in: productIds }, deletedAt: null },
      select: {
        id: true,
        version: true,
        basePrice: true,
        isActive: true,
        stockMode: true,
        stockQuantity: true,
        specGroups: {
          where: { isActive: true },
          select: {
            id: true,
            version: true,
            selectionType: true,
            minSelections: true,
            maxSelections: true,
            isActive: true,
            options: {
              select: {
                id: true,
                version: true,
                extraPrice: true,
                isActive: true,
                stockQuantity: true,
              },
            },
          },
        },
      },
    });
    return { cartItems, products };
  }

  /**
   * 将规范化后的稳定 JSON 做 SHA-256。
   */
  private hashStableJson(payload: unknown): string {
    const json = JSON.stringify(payload);
    return createHash('sha256').update(json).digest('hex');
  }
}
