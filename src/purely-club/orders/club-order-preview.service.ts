/**
 * Club 服务订单价格预计算服务（仅服务购买预览，非建单口径）
 *
 * ════════════════════════════════════════════════════════
 *            金额计算核心规则（修改前必读）
 * ════════════════════════════════════════════════════════
 * 1. 折扣竞争模型（取低、不折上折）：
 *    - 折扣基准单价为 product.price（admin 设定的会员售价）；活动折扣（discount /
 *      discount_day / first_order_discount）均基于 product.price 计算并只取一个最低价活动。
 *    - 本服务额外让会员等级折扣参与竞争：等级折后单价 = round(product.price × memberDiscountRate)，
 *      与活动折后单价取更低者（min）生效，不做折上折。
 *    - 服务购买建单（ClubOrderServiceCreationService.resolveOrderAmounts）已采用与本服务
 *      完全相同的等级竞争取低规则，预览价与建单实付价口径一致。
 * 2. 订单级满减：满减活动同店启用唯一（业务上至多一个）；门槛基于「满减前订单总额 = 竞争胜出单价 × 数量」判断，
 *    满足门槛减一次固定金额、不按数量重复减（满 50 减 8，满 200 也只减 8）。
 *    resolvePricing 传 skipReduce=true 跳过单件满减，再调 resolveOrderReduceDetail 按订单总额计算。
 * 3. 金额精度：内部统一「分」整数；活动折后价用 Decimal.js（ROUND_HALF_UP），等级折后单价用 Math.round，
 *    输出经 Money.toOutputYuan() 转元（两位小数）。
 * 4. 前端严禁业务金额计算：所有金额字段由本服务计算后返回，前端仅做展示；
 *    breakdownItems 的 label/value/isStrikethrough 全部由后端决定。
 * 5. 价格与明细行展示口径（展示模型，非逐行加减勾稽公式）：
 *    - originalPrice：原价小计 (originalPrice ?? price) × 数量，仅用于展示和算总节省，不参与折扣计算；
 *    - member-price 行：「会员售价」= product.price × 数量；
 *    - level-discount 行：「会员等级折扣 X折」，金额 = round(会员售价小计 × (1 - rate))，
 *      与按单价 Math.round 后的实际优惠可能存在几分舍入差；仅会员胜出时正常展示，否则划线；
 *    - promotion-* 行：活动理论优惠 = (product.price − 活动折后单价) × 数量，会员胜出时划线；
 *    - reduce 行：标签由达标满减规则拼接（如「满50减9、满100减20」，无规则时回退「满减优惠」），
 *      金额为订单级满减合计（不乘数量）；划线行（isStrikethrough=true）仅展示，不参与实际扣减。
 */
import { Injectable } from '@nestjs/common';
import { Money } from '../../shared/money.utils';
import { ClubOrderPromotionsService } from './club-order-promotions.service';
import type { ClubServicePricingResolution } from './club-order-promotions.service';
import { ClubOrderServiceContextService } from './club-order-service-context.service';
import type { ClubCurrentContext } from '../stores/club-stores.types';
import type {
  ClubOrderBreakdownItemDto,
  ClubServiceOrderPreviewResponseDto,
  PreviewClubServiceOrderDto,
} from './dto/club-order.dto';
import { resolvePointsDeductionFromAvailablePoints } from './club-order-points.utils';
import { PrismaService } from '../../prisma/prisma.service';
import { ClubOrderPreviewBreakdownService } from './club-order-preview-breakdown.service';
import { settleClubTasksInOrder } from '../shared/club-parallel-settle.helper';
import type {
  ClubBalanceCheckResult,
  ClubBuildPreviewResponseParams,
  ClubResolveServiceOrderAmountsParams,
  ClubServiceOrderAmounts,
} from './club-order-preview.types';

// 对外类型契约保持导出不变（扫码点餐适配器等依赖）
export type {
  ClubMarketingPreviewLine,
  ClubMarketingPreviewResult,
} from './club-order-preview.types';

@Injectable()
export class ClubOrderPreviewService {
  constructor(
    private readonly clubOrderServiceContextService: ClubOrderServiceContextService,
    private readonly clubOrderPromotionsService: ClubOrderPromotionsService,
    private readonly prisma: PrismaService,
    private readonly breakdownService: ClubOrderPreviewBreakdownService,
  ) {}

  /**
   * 单商品服务订单预览：product.price（会员售价）→ 等级折后价/活动价竞争取低
   * → 整单满减 → 积分抵扣 → 余额检查（原价仅用于展示与算总节省）。
   */
  async previewServiceOrder(
    currentContext: ClubCurrentContext,
    dto: PreviewClubServiceOrderDto,
  ): Promise<ClubServiceOrderPreviewResponseDto> {
    const context =
      await this.clubOrderServiceContextService.resolveCreateServiceOrderContext(
        currentContext,
        { storeId: dto.storeId, productId: dto.productId },
      );
    // 定价上下文（门店活动 + 消费次数）、会员等级折扣率、顾客资产（积分 + 余额）
    // 三者互不依赖，并行预加载；结算顺序固定为声明顺序，异常优先级不随调度漂移。
    // 同一请求只取一次活动快照：既省一次 Redis GET，也保证行级定价与订单级满减
    // 基于同一份活动配置，避免缓存恰好在两次加载之间失效导致金额口径不一致。
    // 顾客资产同源读取一次：积分抵扣与余额充足性判断关注的是同一行，
    // 分两次 findUnique 会重复读同一行。这里只读、不锁：预览是纯只读路径，
    // 真正扣减由创建/结算在事务内重新校验。
    const [pricingContext, memberDiscountRate, customer] =
      await settleClubTasksInOrder([
        this.clubOrderPromotionsService.preloadPricingContext(
          context.store.id,
          context.customer.id,
        ),
        this.clubOrderPromotionsService.resolveMemberDiscountRate(
          context.store.id,
          currentContext.user.id,
          currentContext.user.phone,
        ),
        this.prisma.marketingCustomer.findUnique({
          where: { id: context.customer.id },
          select: { points: true, balance: true },
        }),
      ]);
    const pricing = await this.clubOrderPromotionsService.resolvePricing(
      context.store.id,
      context.customer.id,
      context.product.price,
      { skipReduce: true, context: pricingContext },
    );
    const quantity = dto.quantity ?? 1;
    // 订单级金额计算：等级折后单价 vs 活动折后单价取低竞争 + 满减（满减活动至多一个，按满减前总额达门槛减一次）
    const amounts = await this.resolveServiceOrderAmounts({
      storeId: context.store.id,
      productPriceFen: context.product.price,
      originalPriceFen:
        (context.product.originalPrice ?? context.product.price) * quantity,
      quantity,
      pricing,
      memberDiscountRate,
      promotions: pricingContext.promotions,
    });
    // 积分抵扣计算（基于乘以数量后的金额）
    const { pointsDeductFen, pointsUsed } =
      await resolvePointsDeductionFromAvailablePoints(this.prisma, {
        storeId: currentContext.store.id,
        priceAfterDiscountFen: amounts.finalPriceFen,
        usePoints: dto.usePoints === true,
        availablePoints: customer?.points ?? 0,
        // 纯展示算价：允许命中 5s 积分配置缓存（真正扣减由创建 / 结算事务内重算）
        useCachePointsConfig: true,
      });
    // 余额充足性判断（由后端计算，前端仅展示结果）
    const balanceCheck = this.buildBalanceCheck(
      customer?.balance ?? 0,
      amounts.finalPriceFen,
      pointsDeductFen,
    );

    return this.buildPreviewResponse({
      amounts,
      pricing,
      quantity,
      memberDiscountRate,
      pointsDeductFen,
      pointsUsed,
      balanceCheck,
    });
  }

  /**
   * 订单级金额计算：等级折后单价 vs 活动折后单价取低竞争 + 订单级满减（满减活动至多一个、只减一次）。
   *
   * 价格展示基准规则（设计决策，勿修改）：breakdown 首行「会员售价」与 memberBaselinePrice
   * 统一使用 product.price × 数量展示（product.price 即 admin 设定的会员售价）。
   */
  private async resolveServiceOrderAmounts(
    params: ClubResolveServiceOrderAmountsParams,
  ): Promise<ClubServiceOrderAmounts> {
    const {
      storeId,
      productPriceFen,
      originalPriceFen,
      quantity,
      pricing,
      memberDiscountRate,
      promotions,
    } = params;
    const memberBaselineTotalFen = productPriceFen * quantity;

    // 竞争模型：会员等级折后单价 Math.round(product.price × memberDiscountRate) vs 活动折后单价
    // 取更低者生效，不折上折（活动价与扫码点餐一样取低，但本服务基数是 product.price 而非菜单行价）。
    // 本计算与 ClubOrderServiceCreationService.resolveOrderAmounts 同规则（预览与建单一致）。
    const effectiveMemberRate =
      memberDiscountRate != null && memberDiscountRate < 1
        ? memberDiscountRate
        : 1;
    const memberPriceFen = Math.round(productPriceFen * effectiveMemberRate);
    const activityPriceFen = pricing.amountFenBeforeReduce;
    // memberWins 仅在有有效等级折扣（rate < 1）且等级价不高于活动价时为 true；无等级折扣时恒为 false
    const memberWins =
      effectiveMemberRate < 1 && memberPriceFen <= activityPriceFen;
    const bestPriceFen = Math.min(memberPriceFen, activityPriceFen);
    // 满减前应付总额 = 竞争胜出单价 × 数量
    const beforeReduceTotalFen = bestPriceFen * quantity;

    // 满减：满减活动同店启用唯一（至多一个），按订单满减前总额判门槛；
    // 满足门槛减一次固定金额（不随数量翻倍），无达标满减则为 0。
    const reduceDetail =
      await this.clubOrderPromotionsService.resolveOrderReduceDetail(
        storeId,
        beforeReduceTotalFen,
        promotions,
      );
    const orderReduceFen = reduceDetail.totalReduceFen;
    // 最终应付 = 满减前总额 - 满减
    const finalPriceFen = Math.max(beforeReduceTotalFen - orderReduceFen, 0);

    return {
      memberBaselineTotalFen,
      originalPriceFen,
      beforeReduceTotalFen,
      orderReduceFen,
      finalPriceFen,
      // 折扣总额 = 原价 - 最终价（含活动/会员折扣与满减，不含积分）
      discountTotalFen: Math.max(originalPriceFen - finalPriceFen, 0),
      // 活动理论优惠额（分，×数量）：用于 breakdown 展示（会员胜出时划线展示）
      promotionDiscountTotalFen: pricing.promotionDiscountAmountFen * quantity,
      memberWins,
      reduceRules: reduceDetail.reduceRules,
    };
  }

  /**
   * 余额充足性判断：余额 >= 积分抵扣后实付；提示文案由后端拼装（前端仅展示）。
   *
   * 入参是**已读取**的余额（分），不再自行查库——预览的顾客行由调用方一次性读取。
   */
  private buildBalanceCheck(
    customerBalanceFen: number,
    finalPriceFen: number,
    pointsDeductFen: number,
  ): ClubBalanceCheckResult {
    const afterPointsPriceFen = Money.fromDbCents(finalPriceFen)
      .subtractClampedToZero(Money.fromDbCents(pointsDeductFen))
      .toDbCents();
    const balanceEnough = customerBalanceFen >= afterPointsPriceFen;
    const insufficientBalanceMessage = balanceEnough
      ? null
      : `当前余额 ¥${Money.fromDbCents(customerBalanceFen).toFixedOutputYuan()}，本次需支付 ¥${Money.fromDbCents(afterPointsPriceFen).toFixedOutputYuan()}，请先充值`;
    return { balanceEnough, insufficientBalanceMessage, afterPointsPriceFen };
  }

  /** 组装预览响应 DTO：总节省金额 + 价格拆解行 */
  private buildPreviewResponse(
    params: ClubBuildPreviewResponseParams,
  ): ClubServiceOrderPreviewResponseDto {
    const {
      amounts,
      pricing,
      quantity,
      memberDiscountRate,
      pointsDeductFen,
      pointsUsed,
      balanceCheck,
    } = params;
    const totalSavingAmount = Money.fromDbCents(amounts.originalPriceFen)
      .subtractClampedToZero(Money.fromDbCents(amounts.finalPriceFen))
      .toOutputYuan();
    // BUG-5 修复：新增 totalSavingWithPoints，含积分抵扣的总节省
    const totalSavingWithPoints =
      pointsDeductFen > 0
        ? Money.fromDbCents(amounts.originalPriceFen)
            .subtractClampedToZero(
              Money.fromDbCents(balanceCheck.afterPointsPriceFen),
            )
            .toOutputYuan()
        : null;
    const breakdownItems = this.buildServiceOrderBreakdown({
      amounts,
      pricing,
      memberDiscountRate,
    });
    return {
      originalPrice: Money.fromDbCents(amounts.originalPriceFen).toOutputYuan(),
      memberBaselinePrice: Money.fromDbCents(
        amounts.memberBaselineTotalFen,
      ).toOutputYuan(),
      afterDiscountPrice: Money.fromDbCents(
        amounts.beforeReduceTotalFen,
      ).toOutputYuan(),
      reduceAmount: Money.fromDbCents(amounts.orderReduceFen).toOutputYuan(),
      finalPrice: Money.fromDbCents(amounts.finalPriceFen).toOutputYuan(),
      totalSavingAmount,
      totalSavingWithPoints,
      pointsDeductionAmount: Money.fromDbCents(pointsDeductFen).toOutputYuan(),
      pointsUsed,
      afterPointsPrice: Money.fromDbCents(
        balanceCheck.afterPointsPriceFen,
      ).toOutputYuan(),
      promotionId:
        pricing.promotionId !== null ? String(pricing.promotionId) : null,
      promotionType: pricing.promotionType,
      discountRate: pricing.discountRate,
      promotionTag: pricing.promotionTag,
      quantity,
      balanceEnough: balanceCheck.balanceEnough,
      insufficientBalanceMessage: balanceCheck.insufficientBalanceMessage,
      breakdownItems,
    };
  }

  /** 单商品订单价格拆解行构建 */
  private buildServiceOrderBreakdown(params: {
    amounts: ClubServiceOrderAmounts;
    pricing: ClubServicePricingResolution;
    memberDiscountRate: number | null;
  }): ClubOrderBreakdownItemDto[] {
    const { amounts, pricing, memberDiscountRate } = params;
    // 满减传订单级减免金额 orderReduceFen（满减活动至多一个，满足门槛减一次固定金额，不乘数量），
    // 与 previewMarketingLines 的订单级满减传值口径一致
    return this.breakdownService.build({
      memberBaselineFen: amounts.memberBaselineTotalFen,
      originalPriceFen: amounts.originalPriceFen,
      discountAmountFen: amounts.discountTotalFen,
      promotionDiscountAmountFen: amounts.promotionDiscountTotalFen,
      promotionType: pricing.promotionType,
      promotionTag: pricing.promotionTag,
      discountRate: pricing.discountRate,
      totalReduceFen: amounts.orderReduceFen,
      reduceRules: amounts.reduceRules,
      finalPriceFen: amounts.finalPriceFen,
      memberDiscountRate,
      memberWins: amounts.memberWins,
    });
  }
}
