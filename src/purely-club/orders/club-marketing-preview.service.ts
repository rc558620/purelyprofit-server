/**
 * Club 营销多行预览服务（扫码点餐）
 *
 * 从 club-order-preview.service.ts 拆分（refactor 模式）：
 * - ClubOrderPreviewService 专注单商品服务订单预览（C 端服务购买页）
 * - 本服务专注多行营销预览（扫码点餐菜单），消费方为 ScanOrderingPromotionAdapter
 *
 * 折扣/满减核心规则与服务购买预览一致：行内会员等级折后价与活动折后价取低（不折上折），
 * 满减按订单满减前总额判门槛（满减活动同店启用唯一，至多一个，满足门槛减一次固定金额）。
 * 与服务购买预览的差异：
 * - 价格基数是菜单行单价 unitAmountFen（basePrice + 规格加价，原价口径），不是 product.price；
 * - 竞争粒度是「每个购物车行」独立取低（常规参数下各行胜负方向一致），再汇总整单满减；
 * - 优惠券能力未接入（适配层 availableCoupons 恒为空数组）。
 */
import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { ClubOrderPromotionsService } from './club-order-promotions.service';
import type {
  ClubPricingSharedContext,
  ClubServicePricingResolution,
} from './club-order-promotions.service';
import { ClubOrderPreviewBreakdownService } from './club-order-preview-breakdown.service';
import {
  calcPointsRedeemDetail,
  fetchPointsRedeemConfig,
} from './club-order-points.utils';
import type {
  ClubBuildMarketingBreakdownParams,
  ClubLineCompetitionResult,
  ClubLinesPricingResult,
  ClubMarketingPreviewLine,
  ClubMarketingPreviewResult,
  ClubPointsPreviewResult,
} from './club-order-preview.types';
import type { ClubOrderBreakdownItemDto } from './dto/club-order.dto';

@Injectable()
export class ClubMarketingPreviewService {
  constructor(
    private readonly clubOrderPromotionsService: ClubOrderPromotionsService,
    private readonly prisma: PrismaService,
    private readonly breakdownService: ClubOrderPreviewBreakdownService,
  ) {}

  /**
   * 多行营销预览（扫码点餐）：每行独立做等级/活动折扣取低竞争；订单级满减按整单满减前总额判门槛
   * （满减活动同店启用唯一至多一个，满足门槛减一次固定金额，不按数量翻倍）。
   *
   * `customerId` 允许为 null：只读预览链路不会为未建档顾客创建档案，此时按
   * 「无会员资产」口径计算——消费次数 0（首单折扣照常可命中）、可用积分 0。
   * 这与下单时补建出的一条空档案在数值上完全等价。
   */
  async previewMarketingLines(
    storeId: number,
    customerId: number | null,
    clubUserId: number,
    phone: string,
    lines: ClubMarketingPreviewLine[],
    usePoints: boolean,
  ): Promise<ClubMarketingPreviewResult> {
    // 会员折扣率与「门店活动 + 消费次数」预加载互不依赖，串行会各占一次往返。
    // 扫码点餐每次改动购物车都会走这里，并行后省掉一次串行等待。
    const [memberDiscountRate, pricingContext] = await Promise.all([
      this.clubOrderPromotionsService.resolveMemberDiscountRate(
        storeId,
        clubUserId,
        phone,
      ),
      // 与原实现一致：没有行时不预加载，避免无谓的 Redis GET + COUNT
      lines.length > 0
        ? this.clubOrderPromotionsService.preloadPricingContext(
            storeId,
            customerId,
          )
        : Promise.resolve(undefined),
    ]);
    const {
      resolutions,
      competition,
      reduceDetail,
      orderDiscountAmountFen,
      payableAmountFen,
    } = await this.resolveLinesPricing(
      storeId,
      customerId,
      lines,
      memberDiscountRate,
      pricingContext,
    );
    const pointsPreview = await this.resolveMarketingPointsPreview(
      storeId,
      customerId,
      payableAmountFen,
      usePoints,
    );
    const representativeResolution =
      resolutions.find((resolution) => resolution.promotionType !== null) ??
      resolutions[0];
    const breakdownItems = this.buildMarketingBreakdown({
      lines,
      resolutions,
      competition,
      reduceDetail,
      orderDiscountAmountFen,
      payableAmountFen,
      memberDiscountRate,
      representativeResolution,
    });
    return {
      productDiscountAmountFen: competition.productDiscountAmountFen,
      orderDiscountAmountFen,
      memberDiscountFen: competition.memberDiscountFen,
      payableAmountFen,
      ...pointsPreview,
      breakdownItems,
    };
  }

  /**
   * 行级定价：每行 resolvePricing（skipReduce）→ 竞争模型 → 订单级满减
   */
  private async resolveLinesPricing(
    storeId: number,
    customerId: number | null,
    lines: ClubMarketingPreviewLine[],
    memberDiscountRate: number | null,
    // 由 previewMarketingLines 预加载后透传（与会员折扣率并行），为空时才自取
    context?: ClubPricingSharedContext,
  ): Promise<ClubLinesPricingResult> {
    // 门店活动与消费次数对所有行完全一致：预加载一次后透传，避免每行各来一次
    // Redis GET + MySQL COUNT（N 行 = 2N 次查询 → 2 次）。
    // 消费次数只参与首单折扣判定，同一请求内本来就是同一个值，语义不变。
    const resolutions = await Promise.all(
      lines.map((line) =>
        this.clubOrderPromotionsService.resolvePricing(
          storeId,
          customerId,
          line.unitAmountFen,
          { skipReduce: true, context },
        ),
      ),
    );
    // 竞争模型：每行独立取 min(等级折后单价, 活动折后单价)，不折上折——
    // 某行活动胜出时该行等级折扣不生效；各行胜负可不同（breakdown 汇总划线口径见 buildMarketingBreakdown）。
    const competition = this.resolveLineCompetition(
      lines,
      resolutions,
      memberDiscountRate,
    );
    const reduceDetail =
      await this.clubOrderPromotionsService.resolveOrderReduceDetail(
        storeId,
        competition.beforeReduceAmountFen,
        context?.promotions,
      );
    const orderDiscountAmountFen = reduceDetail.totalReduceFen;
    const payableAmountFen = Math.max(
      competition.beforeReduceAmountFen - orderDiscountAmountFen,
      0,
    );
    return {
      resolutions,
      competition,
      reduceDetail,
      orderDiscountAmountFen,
      payableAmountFen,
    };
  }

  /**
   * 营销预览价格拆解行构建（汇总展示模型：等级行与活动行均按全单理论值计算，输的一方划线展示，
   * 因此划线行金额不可参与加减推导小计；应付金额以 payableAmountFen / afterPointsPriceFen 为准）
   */
  private buildMarketingBreakdown(
    params: ClubBuildMarketingBreakdownParams,
  ): ClubOrderBreakdownItemDto[] {
    const {
      lines,
      resolutions,
      competition,
      reduceDetail,
      orderDiscountAmountFen,
      payableAmountFen,
      memberDiscountRate,
      representativeResolution,
    } = params;
    // 活动理论优惠额（分）：各行 resolvePricing 的活动优惠 × 数量后累加（基于理论活动价，与等级竞争结果无关）。
    // 标签/折扣率取 representativeResolution（第一个 promotionType 非空的行，缺省首行）。
    const activityDiscountAmountFen = resolutions.reduce(
      (total, resolution, index) =>
        total + resolution.promotionDiscountAmountFen * lines[index].quantity,
      0,
    );
    const memberBaselineFen = lines.reduce(
      (total, line) => total + line.unitAmountFen * line.quantity,
      0,
    );
    return this.breakdownService
      .build({
        memberBaselineFen,
        originalPriceFen: memberBaselineFen,
        discountAmountFen:
          competition.productDiscountAmountFen +
          orderDiscountAmountFen +
          competition.memberDiscountFen,
        promotionDiscountAmountFen: activityDiscountAmountFen,
        promotionType: representativeResolution?.promotionType ?? null,
        promotionTag: representativeResolution?.promotionTag ?? null,
        discountRate: representativeResolution?.discountRate ?? null,
        totalReduceFen: orderDiscountAmountFen,
        reduceRules: reduceDetail.reduceRules,
        finalPriceFen: payableAmountFen,
        memberDiscountRate,
        // 整单标志（memberDiscountFen > 0）：true 时活动汇总行划线展示、等级行正常展示，反之等级行划线。
        // 常规参数下各行胜负方向一致；等级/活动行均为全单理论值，划线行不可拿来相减推导小计。
        memberWins: competition.memberDiscountFen > 0,
      })
      .filter(
        (item) =>
          item.id !== 'member-price' && item.id !== 'price-before-points',
      );
  }

  /**
   * 行级竞争：每行独立取 min(等级折后单价, 活动折后单价)，不折上折。
   * 返回整单竞争后的满减前总额、活动实际胜出行的优惠总额、等级折扣实际胜出行的优惠总额（均为分）。
   */
  private resolveLineCompetition(
    lines: ClubMarketingPreviewLine[],
    resolutions: ClubServicePricingResolution[],
    memberDiscountRate: number | null,
  ): ClubLineCompetitionResult {
    // 会员等级折扣率有效（0 < rate < 1）时参与行内竞争；否则等级折后单价按基准单价（菜单行单价）计
    const effectiveMemberRate =
      memberDiscountRate != null && memberDiscountRate < 1
        ? memberDiscountRate
        : 1;
    let beforeReduceAmountFen = 0;
    let productDiscountAmountFen = 0;
    let memberDiscountFen = 0;
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index];
      const resolution = resolutions[index];
      const memberPriceFen = Math.round(
        line.unitAmountFen * effectiveMemberRate,
      );
      const activityPriceFen = resolution.amountFenBeforeReduce;
      const bestPriceFen = Math.min(memberPriceFen, activityPriceFen);
      const quantity = line.quantity;
      beforeReduceAmountFen += bestPriceFen * quantity;
      if (memberPriceFen <= activityPriceFen) {
        // 会员折扣胜出（或与活动持平）：优惠来自会员折扣
        memberDiscountFen += (line.unitAmountFen - memberPriceFen) * quantity;
      } else {
        // 活动胜出：优惠来自活动折扣
        productDiscountAmountFen +=
          (line.unitAmountFen - activityPriceFen) * quantity;
      }
    }
    return {
      beforeReduceAmountFen,
      productDiscountAmountFen,
      memberDiscountFen,
    };
  }

  private async resolveMarketingPointsPreview(
    storeId: number,
    customerId: number | null,
    payableAmountFen: number,
    usePoints: boolean,
  ): Promise<ClubPointsPreviewResult> {
    const [config, customer] = await Promise.all([
      // 营销预览是纯展示算价，允许命中积分配置短 TTL 缓存
      fetchPointsRedeemConfig(this.prisma, storeId, { useCache: true }),
      // 带租户条件而非只按主键：customerId 由上游档案定位算出，
      // 但本方法自身不应假设调用方一定安全。
      // 未建档顾客（customerId 为 null）没有积分记录，直接视为 0 积分，省一次查询。
      customerId === null
        ? Promise.resolve(null)
        : this.prisma.marketingCustomer.findFirst({
            where: {
              id: customerId,
              storeId,
              status: 'active',
              deletedAt: null,
            },
            select: { points: true },
          }),
    ]);
    const availablePoints = customer?.points ?? 0;
    const { pointsDeductFen, pointsUsed } = usePoints
      ? calcPointsRedeemDetail(payableAmountFen, config, availablePoints)
      : { pointsDeductFen: 0, pointsUsed: 0 };
    return {
      pointsDeductFen,
      pointsUsed,
      afterPointsPriceFen: Math.max(payableAmountFen - pointsDeductFen, 0),
      redeemRatioPoints: config.redeemRatioPoints,
      availablePoints,
    };
  }
}
