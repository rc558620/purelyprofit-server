import { ConflictException, Injectable } from '@nestjs/common';
import { CLUB_ORDER_ERROR_CODE, clubOrderError } from './club-orders.errors';
import { PrismaService } from '../../prisma/prisma.service';
import { ClubWechatJsapiService } from '../payments/club-wechat-jsapi.service';
import { ClubWechatOpenidService } from '../payments/club-wechat-openid.service';
import { ClubPaymentModeService } from '../payments/club-payment-mode.service';
import type { ClubCurrentContext } from '../stores/club-stores.types';
import { ClubOrderDraftsService } from './club-order-drafts.service';
import { ClubOrderIdempotencyService } from '../shared/club-order-idempotency.service';
import { settleClubTasksInOrder } from '../shared/club-parallel-settle.helper';
import { buildOrderNo } from './club-order-drafts.utils';
import type { ClubServiceOrderMetadata } from './club-order-drafts.types';
import { resolvePointsDeduction } from './club-order-points.utils';
import { ClubOrderPromotionsService } from './club-order-promotions.service';
import type { ClubCreateServiceOrderContext } from './club-order-service-context.service';
import { ClubOrderServiceContextService } from './club-order-service-context.service';
import { MembershipDowngradeService } from '../../purely-profit/member/platform-membership/membership-downgrade.service';
import { MEMBER_ZONE_ORDER_BLOCKED_MESSAGE } from '../../purely-profit/member/platform-membership/membership-downgrade.messages';
import { ClubNewCustomerQuotaService } from '../shared/club-new-customer-quota.service';
import type {
  ClubServiceOrderResponseDto,
  CreateClubServiceOrderDto,
} from './dto/club-order.dto';
import {
  SERVICE_ORDER_IDEMPOTENCY_SCOPE,
  type ClubServiceOrderAmounts,
  executeServiceOrderCreate,
  findReplayableServiceOrderNo,
} from './club-order-service-create.helper';

@Injectable()
export class ClubOrderServiceCreationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clubOrderDraftsService: ClubOrderDraftsService,
    private readonly clubOrderPromotionsService: ClubOrderPromotionsService,
    private readonly clubOrderServiceContextService: ClubOrderServiceContextService,
    private readonly clubWechatJsapiService: ClubWechatJsapiService,
    private readonly clubWechatOpenidService: ClubWechatOpenidService,
    private readonly clubPaymentModeService: ClubPaymentModeService,
    private readonly downgradeService: MembershipDowngradeService,
    private readonly quotaService: ClubNewCustomerQuotaService,
    private readonly idempotencyService: ClubOrderIdempotencyService,
  ) {}

  /**
   * 创建服务购买订单。
   *
   * 串行段只剩「真正有依赖」的部分；互不依赖的分支用
   * `settleClubTasksInOrder` 并行，且错误优先级与改前串行完全一致。
   */
  async createServiceOrder(
    currentContext: ClubCurrentContext,
    dto: CreateClubServiceOrderDto,
    idempotencyKey?: string,
  ): Promise<ClubServiceOrderResponseDto> {
    const idempotency = this.idempotencyService.normalizeKey(idempotencyKey);
    // 重复提交直接复用上一笔订单：否则双击一次就多一单、多扣一次新客额度
    const replayOrderNo = await findReplayableServiceOrderNo(
      this.idempotencyService,
      currentContext.user.id,
      idempotency,
    );
    if (replayOrderNo) {
      return this.replayServiceOrder(currentContext, replayOrderNo);
    }

    const context = await this.resolveOrderContext(currentContext, dto);
    // 支付方式在建单时固化：结算链路据此决定「扣储值余额」还是「仅微信流水」
    const paymentMethod = dto.paymentMethod ?? 'wechat';
    // prepay=false 或余额支付不内联预下单；默认 prepay=true 保持历史行为兼容老版本小程序
    const prepayInline = dto.prepay !== false && paymentMethod === 'wechat';
    const [amounts, prepayOpenid] = await settleClubTasksInOrder([
      this.resolveOrderAmounts(context, currentContext, dto),
      prepayInline
        ? this.resolvePrepayOpenid(currentContext, dto)
        : Promise.resolve<string | null>(null),
    ]);

    // 统一创建时间锚点：微信 time_expire 与草稿 expiresAtMs 同源计算，避免各自 Date.now() 漂移
    const nowMs = Date.now();
    const orderNo = buildOrderNo('service', nowMs);
    if (idempotency) {
      const occupiedOrderNo = await this.idempotencyService.reserve({
        scope: SERVICE_ORDER_IDEMPOTENCY_SCOPE,
        userId: currentContext.user.id,
        key: idempotency,
        orderNo,
      });
      if (occupiedOrderNo && occupiedOrderNo !== orderNo) {
        return this.replayServiceOrder(currentContext, occupiedOrderNo);
      }
    }

    return executeServiceOrderCreate(
      {
        draftsService: this.clubOrderDraftsService,
        contextService: this.clubOrderServiceContextService,
        jsapiService: this.clubWechatJsapiService,
        quotaService: this.quotaService,
        idempotencyService: this.idempotencyService,
      },
      {
        currentContext,
        context,
        amounts,
        orderNo,
        nowMs,
        prepayOpenid,
        paymentMethod,
        prepayInline,
        idempotency,
      },
    );
  }

  /**
   * 门店到期闸门 ∥ 下单上下文解析。
   *
   * 两者都只依赖 `currentContext` / `dto`：闸门读的是门店会员缓存，
   * 上下文解析打两次 DB，串行纯属浪费一次往返。
   * 错误优先级保持「到期拦截优先」，与改前一致。
   */
  private async resolveOrderContext(
    currentContext: ClubCurrentContext,
    dto: CreateClubServiceOrderDto,
  ): Promise<ClubCreateServiceOrderContext> {
    // 会员过期门店停止会员专区的服务购买（无"在途"概念，一律拦截）
    const [, context] = await settleClubTasksInOrder([
      this.downgradeService.assertStoreCanOrder(
        currentContext.store.id,
        MEMBER_ZONE_ORDER_BLOCKED_MESSAGE,
      ),
      this.clubOrderServiceContextService.resolveCreateServiceOrderContext(
        currentContext,
        dto,
      ),
    ]);

    return context;
  }

  /**
   * 新客额度闸门 ∥ 活动快照预加载 → 算价 → 满减 → 积分抵扣。
   *
   * 额度闸门与活动快照只共享 `context`，彼此无依赖。
   * 闸门异常优先抛出（改前是「闸门拦下就不再算价」，语义保持：
   * 现在只是把快照预加载提前发起，被拦时多一次缓存读，不产生任何写）。
   */
  private async resolveOrderAmounts(
    context: ClubCreateServiceOrderContext,
    currentContext: ClubCurrentContext,
    dto: CreateClubServiceOrderDto,
  ): Promise<ClubServiceOrderAmounts> {
    const quantity = dto.quantity ?? 1;

    // 新客额度闸门：新客在额度耗尽时禁止下单，与扫码点餐同一口径
    const [, pricingContext, memberDiscountRate] = await settleClubTasksInOrder(
      [
        this.quotaService.assertAvailableForOrder(
          context.store.id,
          currentContext.user.id,
        ),
        // 整单只加载一次活动快照：行级定价与订单级满减共用，避免重复加载与口径漂移
        this.clubOrderPromotionsService.preloadPricingContext(
          context.store.id,
          context.customer.id,
        ),
        // 与预览同源预加载等级折扣率，保证预览价与建单实付一致
        this.clubOrderPromotionsService.resolveMemberDiscountRate(
          context.store.id,
          currentContext.user.id,
          currentContext.user.phone,
        ),
      ],
    );

    const pricing = await this.clubOrderPromotionsService.resolvePricing(
      context.store.id,
      context.customer.id,
      context.product.price,
      { skipReduce: true, context: pricingContext },
    );

    // 竞争模型与 ClubOrderPreviewService.resolveServiceOrderAmounts 完全一致：
    // 等级折后单价（基于 product.price）与活动折后单价取更低者生效，不折上折。
    const effectiveMemberRate =
      memberDiscountRate != null && memberDiscountRate < 1
        ? memberDiscountRate
        : 1;
    const memberPriceFen = Math.round(
      context.product.price * effectiveMemberRate,
    );
    const activityPriceFen = pricing.amountFenBeforeReduce;
    const memberWins =
      effectiveMemberRate < 1 && memberPriceFen <= activityPriceFen;
    const bestPriceFen = Math.min(memberPriceFen, activityPriceFen);
    const beforeReduceTotalFen = bestPriceFen * quantity;

    // 满减：满减活动同店启用唯一（至多一个），基于订单满减前总额判门槛；
    // 满足门槛减一次固定金额，不随购买数量翻倍（如满 50 减 8，满 200 也只减 8）。
    const orderReduceFen =
      await this.clubOrderPromotionsService.resolveOrderReduceFen(
        context.store.id,
        beforeReduceTotalFen,
        pricingContext.promotions,
      );

    const afterReduceTotalFen = Math.max(
      beforeReduceTotalFen - orderReduceFen,
      0,
    );

    // ── 积分抵扣计算 ──
    // 根据会员等级配置中的积分规则进行计算（含 DB 查询，preview/creation 共用）
    const { pointsDeductFen, pointsUsed } = await resolvePointsDeduction(
      this.prisma,
      currentContext.store.id,
      context.customer.id,
      afterReduceTotalFen,
      dto.usePoints === true,
    );
    const finalAmountFen = Math.max(afterReduceTotalFen - pointsDeductFen, 0);

    return {
      pricing: { ...pricing, memberWins },
      quantity,
      beforeReduceTotalFen,
      orderReduceFen,
      pointsDeductFen,
      pointsUsed,
      finalAmountFen,
    };
  }

  /**
   * 支付模式判定 → openid 解析（与算价完全无关，可并行）。
   *
   * 测试模式不向微信预下单：订单照常落 unpaid，前端改由 confirm-paid 结算。
   * 预下单要求门店已配置微信收款，门店没配时会抛 STORE_PAY_CONFIG_MISSING，
   * 而测试模式根本用不到支付参数，不该被这一步拦死在建单阶段。
   * 因此必须先判模式，再决定是否解析 openid（与改前顺序一致）。
   * 解析不到 openid 时不调起真实微信支付，与其余链路同口径由前端兜底。
   */
  private async resolvePrepayOpenid(
    currentContext: ClubCurrentContext,
    dto: CreateClubServiceOrderDto,
  ): Promise<string | null> {
    const skipWechatPrepay =
      await this.clubPaymentModeService.isManualConfirmPaidAllowed();
    if (skipWechatPrepay) {
      return null;
    }

    return this.clubWechatOpenidService.resolveOpenid(
      currentContext.user.id,
      dto.openid,
    );
  }

  /**
   * 幂等命中：把上一次已创建的草稿原样返回。
   *
   * 草稿只活 15 分钟，过期后再拿同一个键重试时已经没有可复用的订单，
   * 此时明确提示「已提交、去订单列表看」，而不是悄悄再建一单。
   */
  private async replayServiceOrder(
    currentContext: ClubCurrentContext,
    orderNo: string,
  ): Promise<ClubServiceOrderResponseDto> {
    try {
      const draft = await this.clubOrderDraftsService.getDraft<
        ClubServiceOrderMetadata,
        'service'
      >(currentContext.user, orderNo, 'service');
      // 标记复用：前端据此跳过「再次调起收银台 / confirmPaid」，
      // 否则重复点击会把一次下单意图结算两遍
      return {
        ...this.clubOrderDraftsService.toServiceOrderResponse(draft),
        reused: true,
      };
    } catch {
      throw new ConflictException(
        clubOrderError(
          CLUB_ORDER_ERROR_CODE.STATUS_REPLAY_CONFLICT,
          '订单已提交，请稍后在订单列表中查看',
        ),
      );
    }
  }
}
