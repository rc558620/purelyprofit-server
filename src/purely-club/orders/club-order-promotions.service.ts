import { Injectable } from '@nestjs/common';
import { ClubMemberLevelsService } from '../member/member-levels/club-member-levels.service';
import { ClubMemberProfileService } from '../member/member-profile/club-member-profile.service';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { ClubPromotionRepository } from '../shared/club-promotion.repository';
import type { ClubActivePromotionRecord } from '../shared/club-promotion.repository';
import {
  type ClubPricingCandidate,
  type ClubServicePromotionType,
  resolveReduceConfig,
  toDiscountCandidate,
} from './club-order-promotions.utils';

export type { ClubServicePromotionType };

/** 「该顾客在本店已有消费流水」缓存的 key 前缀 */
const CLUB_HAS_CONSUMPTION_KEY_PREFIX = 'club:has-consumption:';
/**
 * 「已有消费」缓存 TTL（秒）：30 天。
 *
 * 只缓存 true：消费流水是单调追加的（退款走独立退款流水，不物理删除），
 * 一旦为真不会回退；false 不缓存，否则首单资格会被缓存拖成「永远有资格」的反向错误。
 * 键按 (storeId, customerId) 拆分，与首单折扣的判定维度一致。
 */
const CLUB_HAS_CONSUMPTION_TTL_SECONDS = 30 * 24 * 60 * 60;

/**
 * 同一请求内可复用的定价上下文。
 *
 * `resolvePricing` 原本每条购物车行都要重新拉一次门店活动与消费次数，
 * 而二者在同一请求内对所有行完全一致。调用方可先用
 * {@link ClubOrderPromotionsService.preloadPricingContext} 预加载一次再透传，
 * 把「每行 2 次查询」压到「每请求 2 次查询」。
 */
export interface ClubPricingSharedContext {
  promotions: ClubActivePromotionRecord[];
  /**
   * 该顾客在本店是否已有消费流水（首单折扣的唯一判定输入）。
   *
   * 原字段为 `consumptionCount`（消费流水条数），但唯一下游用法是「> 0」布尔判断，
   * 计数本身是无效精度：老客流水越多，count 越要在索引里逐行累加。
   */
  hasConsumption: boolean;
}

export interface ClubServicePricingResolution {
  /** 本函数返回的应付单价（分）= 活动折后单价 − 单件满减（skipReduce=true 时满减为 0，即活动折后单价） */
  amountFen: number;
  /**
   * 折扣基准单价（分）= 入参 amountFen（服务/团购券链路为 product.price 会员售价，扫码点餐为菜单行单价）。
   * 本函数不乘 memberDiscountRate；等级折扣竞争由上层调用方自行比较。
   */
  memberBaselineFen: number;
  /** 本函数优惠金额（分）= 入参基准单价 − 结果 amountFen（单件口径，skipReduce=true 时仅为活动折扣优惠） */
  discountAmountFen: number;
  /** 活动折扣竞争胜出的活动 ID（力度最大的一个活动；不代表上层等级折扣竞争结果） */
  promotionId: number | null;
  /** 活动折扣竞争胜出的活动类型 */
  promotionType: ClubServicePromotionType | null;
  /**
   * 活动折扣竞争胜者的折扣率（0-100 数值，可含 1 位小数，如 79 表示 7.9 折）
   *
   * 注意：与 memberDiscountRate（0-1 小数）格式不同，传入展示格式化前需除以 100。
   */
  discountRate: number | null;
  /** 活动标签（如 "限时 7 折"） */
  promotionTag: string | null;
  /**
   * 活动折扣理论优惠金额（单件，分）= 基准单价 − 活动折后单价。
   * 未做等级折扣竞争；上层若等级折扣胜出，此值仅作划线展示，不代表实际扣减。
   */
  promotionDiscountAmountFen: number;
  /** 本函数计算的单件满减减免金额（分），skipReduce=true 时为 0 */
  totalReduceFen: number;
  /**
   * 满减前单价（分）= 活动折后单价（未命中活动则为基准单价）。
   *
   * 供上层调用方（预览/团购券/建单/扫码点餐）做等级折扣竞争后，
   * 乘以数量得到订单满减前总额，再调 resolveOrderReduceDetail 计算整单满减。
   */
  amountFenBeforeReduce: number;
  /**
   * 会员等级折扣是否在竞争取低中胜出（由上层做等级竞争的调用方回填，纯内部字段）：
   * true 时活动折扣未实际扣减（展示行划线），活动统计不应记为活动生效。
   */
  memberWins?: boolean;
}

@Injectable()
export class ClubOrderPromotionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clubMemberProfileService: ClubMemberProfileService,
    private readonly clubMemberLevelsService: ClubMemberLevelsService,
    private readonly clubPromotionRepository: ClubPromotionRepository,
    private readonly redisService: RedisService,
  ) {}

  /**
   * 预加载一次门店定价上下文（活动列表 + 首单资格），供多行定价复用。
   *
   * 语义不变性：首单资格只参与「首单折扣」判定，同一请求内本就是同一个值，
   * 预加载一次不会改变任何一行的判定结果。
   *
   * `customerId` 为 null 表示顾客尚未建档（只读预览路径不建档）：此时没有任何
   * 消费流水，按「无消费」处理，跳过存在性查询。
   */
  async preloadPricingContext(
    storeId: number,
    customerId: number | null,
  ): Promise<ClubPricingSharedContext> {
    const [promotions, hasConsumption] = await Promise.all([
      this.clubPromotionRepository.loadActivePromotions(storeId),
      customerId === null
        ? Promise.resolve(false)
        : this.hasConsumption(storeId, customerId),
    ]);
    return { promotions, hasConsumption };
  }

  /**
   * 该顾客在本店是否已有消费流水。
   *
   * 只服务「首单折扣」的布尔判定，因此用 LIMIT 1 的存在性查询而不是 count(*)：
   * count 必须在索引里把命中的全部流水逐行累加，门店消费量越大越慢；存在性查询
   * 命中第一行即停。与 products/club-product-promotion.service.ts 的同口径写法一致。
   *
   * 结果为 true 时写长 TTL 缓存：购物车每次改量都会跑一次本查询，而老客的答案
   * 一旦为真就不再变化——不缓存等于让老客每次加购都重复验证同一件事。
   */
  private async hasConsumption(
    storeId: number,
    customerId: number,
  ): Promise<boolean> {
    const cacheKey = `${CLUB_HAS_CONSUMPTION_KEY_PREFIX}${storeId}:${customerId}`;
    if (await this.readHasConsumptionCache(cacheKey)) {
      return true;
    }

    const row = await this.prisma.marketingConsumption.findFirst({
      where: { storeId, customerId },
      select: { id: true },
    });
    if (row === null) {
      return false;
    }

    void this.writeHasConsumptionCache(cacheKey);
    return true;
  }

  /** 读缓存；缓存不可用时按未命中处理（宁可多查一次库，也不能误判首单资格） */
  private async readHasConsumptionCache(cacheKey: string): Promise<boolean> {
    try {
      return (await this.redisService.get(cacheKey)) === '1';
    } catch {
      return false;
    }
  }

  /** 回填缓存；失败不影响定价（下一请求多查一次库即可） */
  private async writeHasConsumptionCache(cacheKey: string): Promise<void> {
    try {
      await this.redisService.set(
        cacheKey,
        '1',
        CLUB_HAS_CONSUMPTION_TTL_SECONDS,
      );
    } catch {
      // 缓存写入失败不影响首单资格判定
    }
  }

  /**
   * 活动折扣竞争与单件满减计算（不含会员等级折扣率竞争）
   *
   * 计算流水线：
   *   基准单价 amountFen → [活动折扣竞争取最低单价] → 活动折后单价 → [单件满减] → 本函数应付单价
   *
   * 规则说明：
   *   - 活动折扣（discount / discount_day / first_order_discount）均基于 amountFen 计算，
   *     彼此互斥只取一个折后价最低者（须严格低于基准价），不做折上折；
   *     首单折扣仅在顾客本店无消费流水（hasConsumption=false）时参与。
   *     （上游写库保证同店同类型 enabled=true 活动至多一条，故折扣候选至多这三类各一个。）
   *   - 本函数不读取也不乘以 memberDiscountRate：是否让等级折后单价参与竞争由上层决定——
   *     服务预览/建单/团购券/商品卡片/扫码点餐均在上层与活动折后单价取低。
   *   - 单件满减（仅 skipReduce=false 时）：满减活动业务上至多一个（同店 reduce 启用唯一），
   *     按「活动折后单价」判门槛，满足则减固定 reduceAmount 一次、不随数量翻倍；
   *     预览与下单均传 skipReduce=true，改由订单级 resolveOrderReduceDetail 计算。
   *
   * @param amountFen 折扣基准单价（分）：服务/团购券传 product.price（会员售价），扫码点餐传菜单行单价（basePrice+规格加价）
   * @param options.skipReduce true 时跳过满减计算，由调用方基于订单总额重新计算
   * @param options.context 预加载的定价上下文；缺省时自行加载（单行调用方无需感知）
   */
  async resolvePricing(
    storeId: number,
    customerId: number | null,
    amountFen: number,
    options?: {
      skipReduce?: boolean;
      context?: ClubPricingSharedContext;
    },
  ): Promise<ClubServicePricingResolution> {
    const { promotions, hasConsumption } =
      options?.context ??
      (await this.preloadPricingContext(storeId, customerId));

    // 1. 折扣基准价 = 入参 amountFen。
    //    此处不乘 memberDiscountRate：活动折扣必须统一基于该基准价计算，若先乘等级折扣率，
    //    活动折扣就会叠在等级折后价上形成折上折；等级折扣由上层另行算等级折后价后取低竞争。
    const baselineAmountFen = amountFen;

    // 2. 活动折扣竞争：候选活动（同类型启用唯一，至多三类各一个）均基于基准单价计算，
    //    只取折后单价最低的一个（互斥，不折上折）
    let bestDiscount: ClubPricingCandidate | null = null;

    for (const promotion of promotions) {
      const candidate = toDiscountCandidate(
        promotion,
        baselineAmountFen,
        hasConsumption,
      );
      if (
        candidate &&
        candidate.amountFen < baselineAmountFen &&
        (!bestDiscount || candidate.amountFen < bestDiscount.amountFen)
      ) {
        bestDiscount = candidate;
      }
    }

    const chosenDiscount = bestDiscount as ClubPricingCandidate | null;
    const afterDiscountFen = chosenDiscount?.amountFen ?? baselineAmountFen;

    // 3. 单件满减（skipReduce=false 时）：门槛基于活动折后单价 afterDiscountFen 判断；
    //    满减活动同店启用唯一，正常只有 0 或 1 条 reduce，满足门槛即减一次固定金额。
    //    skipReduce=true 时跳过，由调用方基于订单满减前总额调 resolveOrderReduceDetail 重算。
    let totalReduceFen = 0;
    if (!options?.skipReduce) {
      for (const promotion of promotions) {
        if (promotion.type !== 'reduce') continue;
        const reduceConfig = resolveReduceConfig(promotion.params);
        if (!reduceConfig || afterDiscountFen < reduceConfig.thresholdFen)
          continue;
        totalReduceFen += reduceConfig.reduceAmountFen;
      }
    }

    // 4. 本函数应付单价 = 活动折后单价 − 单件满减（不为负）；
    //    amountFenBeforeReduce 始终保留活动折后单价，供上层做等级竞争与订单级满减
    const finalAmountFen = Math.max(afterDiscountFen - totalReduceFen, 0);
    const amountFenBeforeReduce = afterDiscountFen;

    return {
      amountFen: finalAmountFen,
      memberBaselineFen: baselineAmountFen,
      discountAmountFen: Math.max(amountFen - finalAmountFen, 0),
      promotionId: chosenDiscount?.promotionId ?? null,
      promotionType: chosenDiscount?.promotionType ?? null,
      discountRate: chosenDiscount?.discountRate ?? null,
      promotionTag: chosenDiscount?.promotionTag ?? null,
      promotionDiscountAmountFen:
        chosenDiscount?.promotionDiscountAmountFen ?? 0,
      totalReduceFen,
      amountFenBeforeReduce,
    };
  }

  /**
   * 基于订单满减前总额计算满减减免金额（分）
   *
   * 满减规则（业务上一个门店只有一个满减活动）：
   *   - 同店同类型启用唯一：MarketingPromotionsService 在事务 + 门店 advisory lock 下保证
   *     enabled=true 的 reduce 至多一条，故业务上最多只有一个满减活动参与。
   *   - 门槛基于订单满减前总额（竞争胜出单价 × 数量之和）判断，而非单件价格。
   *   - 满足门槛就减一次固定 reduceAmount，不按购买数量重复减（满 50 减 8，总额 ¥200 也只减 ¥8）。
   *   - 代码以循环遍历活动列表实现；若极端脏数据绕过写库约束存在多条启用 reduce，循环会将达标的都计入。
   *
   * @param orderTotalFen 订单满减前总额（分）= 竞争胜出单价 × 数量
   * @param promotions 调用方预加载的活动快照；传入后复用，避免同请求重复加载
   */
  async resolveOrderReduceFen(
    storeId: number,
    orderTotalFen: number,
    promotions?: ClubActivePromotionRecord[],
  ): Promise<number> {
    const detail = await this.resolveOrderReduceDetail(
      storeId,
      orderTotalFen,
      promotions,
    );
    return detail.totalReduceFen;
  }

  /**
   * 基于订单满减前总额计算满减优惠明细（含门槛规则，用于生成“满xxx减xxx”展示标签）
   * 口径同 resolveOrderReduceFen：满减活动同店启用唯一，正常 reduceRules 只有 0 或 1 条规则。
   *
   * @param orderTotalFen 订单满减前总额（分）= 竞争胜出单价 × 数量之和
   * @param promotions 已加载的活动列表；缺省时自行加载（复用调用方上下文可省一次 Redis GET）
   */
  async resolveOrderReduceDetail(
    storeId: number,
    orderTotalFen: number,
    promotions?: ClubActivePromotionRecord[],
  ): Promise<{
    totalReduceFen: number;
    reduceRules: Array<{ thresholdFen: number; reduceAmountFen: number }>;
  }> {
    const activePromotions =
      promotions ??
      (await this.clubPromotionRepository.loadActivePromotions(storeId));
    let totalReduceFen = 0;
    const reduceRules: Array<{
      thresholdFen: number;
      reduceAmountFen: number;
    }> = [];
    for (const promotion of activePromotions) {
      if (promotion.type !== 'reduce') continue;
      const reduceConfig = resolveReduceConfig(promotion.params);
      if (!reduceConfig || orderTotalFen < reduceConfig.thresholdFen) continue;
      totalReduceFen += reduceConfig.reduceAmountFen;
      reduceRules.push({
        thresholdFen: reduceConfig.thresholdFen,
        reduceAmountFen: reduceConfig.reduceAmountFen,
      });
    }
    return { totalReduceFen, reduceRules };
  }

  /**
   * 会员等级折扣率。`clubUserId` 参与顾客档案定位（两层锚定，见
   * ClubMemberProfileService.getSnapshotByStoreIdentity）——只按 phone 匹配时，
   * 档案错乱场景下会把别人的会员等级当成自己的。
   */
  async resolveMemberDiscountRate(
    storeId: number,
    clubUserId: number,
    phone: string,
  ): Promise<number | null> {
    const snapshot =
      await this.clubMemberProfileService.getSnapshotByStoreIdentity(
        storeId,
        clubUserId,
        phone,
      );
    if (!snapshot) {
      return null;
    }

    const levelConfig =
      await this.clubMemberLevelsService.resolveCurrentLevelConfig(snapshot);
    return levelConfig.discountRate > 0 && levelConfig.discountRate < 1
      ? levelConfig.discountRate
      : null;
  }
}
