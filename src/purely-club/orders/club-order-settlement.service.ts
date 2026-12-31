import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { CLUB_ORDER_ERROR_CODE, clubOrderError } from './club-orders.errors';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { Money } from '../../shared/money.utils';
import { CacheInvalidatorService } from '../../redis/invalidator';
import { queryCustomerTierThresholds } from '../../purely-profit/marketing/marketing.query';
import { fetchPointsEarnConfig } from './club-order-points.utils';
import { debitCustomerBalance } from '../payments/club-balance-settlement.utils';
import { applyCustomerMetrics } from '../shared/club-customer-metrics.helper';
import {
  ClubPaymentSettlementTemplate,
  ClubSettlementAlreadyAppliedError,
} from '../payments/club-payment-settlement.template';
import { ClubPaymentLockService } from '../payments/club-payment-lock.service';
import { ClubOrderDraftsService } from './club-order-drafts.service';
import type {
  ClubOrderDraftPayload,
  ClubOrderPaidObservationOptions,
  ClubServiceOrderMetadata,
} from './club-order-drafts.types';
import {
  CLUB_MEMBER_NOT_FOUND_MESSAGE,
  CLUB_PRODUCT_NOT_FOUND_MESSAGE,
  CLUB_SERVICE_CONFIRM_NOT_ALLOWED_MESSAGE,
} from './club-orders.constants';
import type {
  ClubOrderStatusResponseDto,
  ClubServiceOrderResponseDto,
} from './dto/club-order.dto';
import {
  awardConsumptionPoints,
  deductCustomerPoints,
  resolvePointsMultiplier,
} from './club-order-settlement-points.utils';
import { isConsumptionOrderNoDuplicate } from './club-order-settlement-idempotency.utils';
import type { ClubPointsSettlementRules } from './club-order-settlement-points.utils';

/** 服务订单结算所需的门店级只读规则快照（事务外预加载） */
interface SettlementRules {
  tierThresholds: { gold: number; diamond: number };
  points: ClubPointsSettlementRules;
}

@Injectable()
export class ClubOrderSettlementService extends ClubPaymentSettlementTemplate<
  ClubServiceOrderMetadata,
  'service',
  ClubServiceOrderResponseDto
> {
  protected readonly memberNotFoundMessage = CLUB_MEMBER_NOT_FOUND_MESSAGE;

  constructor(
    prisma: PrismaService,
    clubOrderDraftsService: ClubOrderDraftsService,
    cacheInvalidatorService: CacheInvalidatorService,
    paymentLockService: ClubPaymentLockService,
  ) {
    super(
      prisma,
      clubOrderDraftsService,
      cacheInvalidatorService,
      paymentLockService,
    );
  }

  /**
   * 事务外并行预加载等级阈值与积分规则。
   *
   * 这三项都是门店级低频变更的只读配置，原本散落在事务内的扣款 / 积分奖励
   * 子过程里串行查库；外提后不占用交互式事务的单连接，也把 3 次串行 RTT
   * 压成 1 次并行 RTT。配置若在事务期间变更，取事务开始前的快照，与原有
   * 「事务内某一时点读取」语义等价（配置变更本身不参与资金条件更新）。
   */
  protected async preloadSettlementRules(
    draft: ClubOrderDraftPayload<ClubServiceOrderMetadata, 'service'>,
  ): Promise<SettlementRules> {
    const [tierThresholds, pointsEarnConfig, pointsMultiplier] =
      await Promise.all([
        queryCustomerTierThresholds(this.prisma, draft.storeId),
        fetchPointsEarnConfig(this.prisma, draft.storeId),
        resolvePointsMultiplier(this.prisma, draft.storeId),
      ]);
    return {
      tierThresholds,
      points: { pointsEarnConfig, pointsMultiplier },
    };
  }

  /**
   * 落账入口：先处理「迟到支付回调」，再交给基类。
   *
   * 本地按 `expiresAtMs` 判过期，判据是**读草稿的时刻**而不是付款时刻：
   * 用户在截止前付款、微信回调晚到（网络抖动 / 回调重投）时，草稿已被置为 expired，
   * 直接落账会被 `assertDraftPayable` 拒绝，结果是钱收了、订单永不生效。
   *
   * 与充值单同口径（见 ClubRechargeSettlementService.withPaymentObservation）：
   * 只对**微信回调**放行。余额支付与手动确认走的是用户/开发态主动入口，
   * 订单过期就该拒绝，不能靠它们把过期单重新激活。
   */
  override completePaidDraft(
    draft: ClubOrderDraftPayload<ClubServiceOrderMetadata, 'service'>,
    paymentMeta?: ClubOrderPaidObservationOptions,
  ): Promise<ClubServiceOrderResponseDto> {
    const isLateWechatCallback =
      paymentMeta?.paymentConfirmationSource === 'wechat_callback' &&
      draft.status === 'expired';

    return super.completePaidDraft(
      isLateWechatCallback
        ? { ...draft, status: 'pending', failureReason: null }
        : draft,
      paymentMeta,
    );
  }

  protected assertDraftPayable(
    status: ClubOrderStatusResponseDto['status'],
  ): void {
    if (status !== 'pending') {
      throw new BadRequestException(
        clubOrderError(
          CLUB_ORDER_ERROR_CODE.STATUS_CONFIRM_NOT_ALLOWED,
          CLUB_SERVICE_CONFIRM_NOT_ALLOWED_MESSAGE,
        ),
      );
    }
  }

  protected async persistPaidDraft(
    tx: Prisma.TransactionClient,
    draft: ClubOrderDraftPayload<ClubServiceOrderMetadata, 'service'>,
    rules?: unknown,
    paymentMeta?: ClubOrderPaidObservationOptions,
  ): Promise<void> {
    const snapshot = rules as SettlementRules | undefined;
    this.logger.log(
      `开始结算订单: orderNo=${draft.orderNo}, storeId=${draft.storeId}, customerId=${draft.customerId}`,
    );
    const settlementContext = await this.loadSettlementContext(tx, draft);
    this.logger.log(
      `加载结算上下文: customerId=${settlementContext.customer.id}, currentTotalSpent=${settlementContext.customer.totalSpent}, currentBalance=${settlementContext.customer.balance}`,
    );

    // 支付方式决定是否动储值余额：微信支付的款项已在渠道侧收讫，
    // 本地只记台账/扣库存/发积分，绝不能再扣一次顾客余额（历史实现无条件扣款）。
    // - 微信回调：钱一定在微信侧，无论草稿写的是什么支付方式都不扣余额；
    // - 余额支付入口：paymentMeta 为空，按草稿固化的 paymentMethod 扣余额；
    // - 历史草稿没有该字段，按 wechat 处理，避免老订单被二次扣款。
    const isWechatCallback =
      paymentMeta?.paymentConfirmationSource === 'wechat_callback';
    const payByBalance =
      !isWechatCallback && draft.metadata.paymentMethod === 'balance';
    const pointsDeductFen = draft.metadata.pointsDeductFen;
    // 累计消费/流水口径 = 实付 + 积分抵扣，与支付方式无关
    const settlementAmountFen = draft.amountFen + pointsDeductFen;
    const balancePaidFen = payByBalance ? draft.amountFen : 0;

    // 幂等闸门必须排在余额校验与所有扣减之前：
    // 消费流水以订单号唯一，重复落账会在插流水时撞唯一索引，整笔结算回滚。
    // 不能等余额校验之后再做 —— 重放时余额已被扣过一次，先校验会先抛「余额不足」，
    // 把本该静默跳过的幂等命中误报成业务失败，支付回调于是继续重投。
    await this.claimConsumption(
      tx,
      draft,
      settlementContext.customer.id,
      balancePaidFen,
      pointsDeductFen,
      payByBalance ? 'balance' : 'wechat',
      isWechatCallback
        ? (paymentMeta.paymentTransactionId ?? undefined)
        : undefined,
    );

    // 只有余额支付才需要校验储值余额
    if (payByBalance && settlementContext.customer.balance < balancePaidFen) {
      throw new BadRequestException(
        clubOrderError(
          CLUB_ORDER_ERROR_CODE.RULE_BALANCE_INSUFFICIENT,
          `余额不足，当前余额 ¥${Money.fromDbCents(settlementContext.customer.balance).toFixedOutputYuan()}，需支付 ¥${Money.fromDbCents(balancePaidFen).toFixedOutputYuan()}`,
        ),
      );
    }

    // decrementProductStock、increasePromotionUsage 互不依赖，可并行
    await Promise.all([
      this.decrementProductStock(tx, draft),
      this.increasePromotionUsage(tx, draft),
    ]);

    // debitCustomerBalance、deductCustomerPoints、awardConsumptionPoints 都操作同一行 marketingCustomer，需串行
    if (payByBalance) {
      await debitCustomerBalance(tx, {
        customerId: settlementContext.customer.id,
        storeId: draft.storeId,
        balancePaidFen,
        metrics: {
          // 累计消费口径与消费流水 amount 一致（含积分抵扣部分）
          settlementAmountFen,
        },
        tierThresholds: snapshot?.tierThresholds,
      });
    } else {
      // 微信支付不扣余额，但累计消费 / 到店次数 / 等级仍必须落账
      const metricsSnapshot = await applyCustomerMetrics(tx, {
        customerId: settlementContext.customer.id,
        storeId: draft.storeId,
        balanceDelta: 0,
        totalSpentDelta: settlementAmountFen,
        visitCountDelta: 1,
        touchLastVisitAt: true,
        tierThresholds: snapshot?.tierThresholds,
      });
      if (!metricsSnapshot) {
        throw new NotFoundException(
          clubOrderError(
            CLUB_ORDER_ERROR_CODE.RESOURCE_MEMBER_NOT_FOUND,
            CLUB_MEMBER_NOT_FOUND_MESSAGE,
          ),
        );
      }
    }
    // 若使用了积分抵扣，结算时从账户中扣除
    if (draft.metadata.pointsUsed > 0) {
      await deductCustomerPoints(
        tx,
        draft,
        settlementContext.customer.id,
        draft.metadata.pointsUsed,
      );
    }
    // 根据消费金额和积分规则增加积分
    // 此操作也修改 marketingCustomer 的 points 字段，必须在 deductCustomerPoints 之后执行
    await awardConsumptionPoints(
      tx,
      draft,
      settlementContext.customer.id,
      snapshot?.points,
    );
  }

  protected override async recoverSettledDraft(
    draft: ClubOrderDraftPayload<ClubServiceOrderMetadata, 'service'>,
  ): Promise<ClubOrderDraftPayload<ClubServiceOrderMetadata, 'service'>> {
    const consumption = await this.prisma.marketingConsumption.findFirst({
      where: { orderNo: draft.orderNo },
      select: { paymentTransactionId: true },
    });
    return consumption?.paymentTransactionId
      ? { ...draft, paymentTransactionId: consumption.paymentTransactionId }
      : draft;
  }

  protected toResponse(
    draft: ClubOrderDraftPayload<ClubServiceOrderMetadata, 'service'>,
  ): ClubServiceOrderResponseDto {
    return this.clubOrderDraftsService.toServiceOrderResponse(draft);
  }

  private async loadSettlementContext(
    tx: Prisma.TransactionClient,
    draft: ClubOrderDraftPayload<ClubServiceOrderMetadata, 'service'>,
  ): Promise<{
    customer: {
      id: number;
      totalSpent: number;
      balance: number;
    };
    product: {
      id: number;
      stock: number;
    };
  }> {
    // 顾客档案必须显式绑定。若把 null 转成 undefined 再传进 where，Prisma 会忽略
    // id 条件，查询退化成「按门店取任意顾客」，把消费记到别人头上。
    if (draft.customerId === null) {
      throw new NotFoundException(
        clubOrderError(
          CLUB_ORDER_ERROR_CODE.RESOURCE_MEMBER_NOT_FOUND,
          CLUB_MEMBER_NOT_FOUND_MESSAGE,
        ),
      );
    }

    const [customer, product] = await Promise.all([
      tx.marketingCustomer.findFirst({
        where: {
          id: draft.customerId,
          storeId: draft.storeId,
          deletedAt: null,
        },
        select: {
          id: true,
          totalSpent: true,
          balance: true,
        },
      }),
      tx.marketingProduct.findFirst({
        where: {
          id: draft.metadata.productId,
          storeId: draft.storeId,
          isActive: true,
        },
        select: {
          id: true,
          stock: true,
        },
      }),
    ]);

    if (!customer) {
      throw new NotFoundException(
        clubOrderError(
          CLUB_ORDER_ERROR_CODE.RESOURCE_MEMBER_NOT_FOUND,
          CLUB_MEMBER_NOT_FOUND_MESSAGE,
        ),
      );
    }

    if (!product || product.stock <= 0) {
      throw new NotFoundException(
        clubOrderError(
          CLUB_ORDER_ERROR_CODE.RESOURCE_PRODUCT_NOT_FOUND,
          CLUB_PRODUCT_NOT_FOUND_MESSAGE,
        ),
      );
    }

    return {
      customer,
      product,
    };
  }

  /**
   * 写消费流水，同时充当本单的**结算幂等凭据**。
   *
   * `order_no` 上有部分唯一索引（NULL 除外）：同一订单第二次落账会在这里抛 P2002，
   * 事务整体回滚 —— 余额、库存、积分、流水一个都不会重复写。
   * 命中时抛出哨兵异常而不是就地 return，避免在已 aborted 的事务里继续读写。
   */
  private async claimConsumption(
    tx: Prisma.TransactionClient,
    draft: ClubOrderDraftPayload<ClubServiceOrderMetadata, 'service'>,
    customerId: number,
    balancePaidFen: number,
    pointsDeductFen: number,
    payType: 'balance' | 'wechat',
    paymentTransactionId?: string,
  ): Promise<void> {
    try {
      await tx.marketingConsumption.create({
        data: {
          storeId: draft.storeId,
          customerId,
          // 消费总额 = 实付 + 积分抵扣（与支付方式无关，微信支付时余额支付额恒为 0）
          amount: draft.amountFen + pointsDeductFen,
          balancePaid: balancePaidFen,
          pointsDeducted: pointsDeductFen,
          // 积分侧事实源：与 pointsDeducted（金额分）配合可独立核对抵扣比例
          actualPointsDeducted: draft.metadata.pointsUsed,
          payType,
          itemsSummary: draft.metadata.productName,
          // 成本合计快照：下单时固化的商品成本 × 数量（无成本价则为 null）
          costAmount:
            draft.metadata.costPriceFen != null
              ? draft.metadata.costPriceFen * (draft.metadata.quantity ?? 1)
              : null,
          promotionId: draft.metadata.promotionId,
          orderNo: draft.orderNo,
          ...(paymentTransactionId ? { paymentTransactionId } : {}),
        },
      });
    } catch (error) {
      if (!isConsumptionOrderNoDuplicate(error)) throw error;
      this.logger.warn(
        `订单 ${draft.orderNo} 的消费流水已存在，按已结算处理并跳过重复扣减`,
      );
      throw new ClubSettlementAlreadyAppliedError(draft.orderNo);
    }
  }

  private async decrementProductStock(
    tx: Prisma.TransactionClient,
    draft: ClubOrderDraftPayload<ClubServiceOrderMetadata, 'service'>,
  ): Promise<void> {
    // BUG-2 修复：根据购买数量扣减库存，而非硬编码 1
    const quantity = draft.metadata.quantity ?? 1;
    const result = await tx.marketingProduct.updateMany({
      where: {
        id: draft.metadata.productId,
        storeId: draft.storeId,
        stock: { gte: quantity },
      },
      data: {
        stock: { decrement: quantity },
      },
    });
    if (result.count === 0) {
      throw new NotFoundException(
        clubOrderError(
          CLUB_ORDER_ERROR_CODE.RESOURCE_PRODUCT_NOT_FOUND,
          CLUB_PRODUCT_NOT_FOUND_MESSAGE,
        ),
      );
    }
  }

  private async increasePromotionUsage(
    tx: Prisma.TransactionClient,
    draft: ClubOrderDraftPayload<ClubServiceOrderMetadata, 'service'>,
  ): Promise<void> {
    if (!draft.metadata.promotionId || draft.metadata.memberWins) {
      return;
    }

    // 只累计折扣活动自身实际产生的优惠（单件活动优惠 × 数量），不混入整单满减金额；
    // 会员等级折扣胜出（memberWins）时活动未实际生效，已在上方拦截。
    const activityDiscountTotalFen =
      draft.metadata.promotionDiscountAmountFen *
      (draft.metadata.quantity ?? 1);
    if (activityDiscountTotalFen <= 0) {
      return;
    }

    await tx.marketingPromotion.updateMany({
      where: {
        id: draft.metadata.promotionId,
        storeId: draft.storeId,
      },
      data: {
        usageCount: { increment: 1 },
        totalDiscount: { increment: activityDiscountTotalFen },
      },
    });
  }
}
