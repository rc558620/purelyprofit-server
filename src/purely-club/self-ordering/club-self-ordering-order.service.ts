// 自助下单建单服务：幂等闸门 → 门禁校验 → 服务端定价 → 事务内建单（预检库存，不立即入房账）
//
// 核心边界：
// - 建单只产生 paymentStatus='unpaid' 的待支付订单，不写 SpaceSessionItem、不扣库存、不通知商家；
// - 建单事务内按可用库存做加锁预检：库存不足直接报错回滚，保证「没有库存下不了单」；
// - 支付成功后由 ClubSelfOrderingPaymentSettlementService 同事务完成严格扣库存 + 入房账 + 置已支付。
import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { ClubCurrentStoreContextService } from '../stores/club-current-store-context.service';
import { loadSelfOrderSpaceLabels } from './self-order-space-label.helper';
import type { AuthenticatedUser } from '../../purely-profit/auth/strategies/jwt.strategy';
import {
  CLUB_SELF_ORDERING_ERROR_CODE,
  clubSelfOrderingError,
} from './club-self-ordering.errors';
import {
  createSelfOrderNo,
  hashSelfOrderCreateRequest,
} from './club-self-ordering.utils';
import {
  SELF_ORDER_LIST_SELECT,
  toSelfOrderResponse,
} from './club-self-ordering-order.mapper';
import { ClubSelfOrderingPricingService } from './club-self-ordering-pricing.service';
import { ClubSelfOrderingWechatVerifyService } from './club-self-ordering-wechat-verify.service';
import { ClubSelfOrderingIdempotencyService } from './club-self-ordering-order.idempotency.service';
import { ClubSelfOrderingGateService } from './club-self-ordering-order.gate.service';
import { assertSelfOrderStockAvailable } from './club-self-ordering-stock.helper';
import {
  buildSelfOrderListPage,
  planMySelfOrders,
} from './club-self-ordering-order.query';
import { buildSelfOrderCreateData } from './club-self-ordering-order.writer';
import type { CreateSelfOrderDto } from './dto/create-self-order.dto';
import type { QuoteSelfOrderResponseDto } from './dto/quote-self-order.dto';
import type { ClubSelfOrderStatusQueryDto } from './dto/club-self-order-status-query.dto';
import type { ListMySelfOrdersQueryDto } from './dto/list-my-self-orders.dto';
import type { SelfOrderCreation } from './club-self-ordering-order.types';

/** 待支付订单有效期：超时后不再允许发起支付（超时未支付的单永不入房账） */
export const SELF_ORDER_PAYMENT_TIMEOUT_MS = 15 * 60 * 1000;

@Injectable()
export class ClubSelfOrderingOrderService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly pricingService: ClubSelfOrderingPricingService,
    private readonly wechatVerifyService: ClubSelfOrderingWechatVerifyService,
    private readonly idempotency: ClubSelfOrderingIdempotencyService,
    private readonly gate: ClubSelfOrderingGateService,
    private readonly currentStoreContext: ClubCurrentStoreContextService,
  ) {}

  async create(
    user: AuthenticatedUser,
    dto: CreateSelfOrderDto,
    idempotencyKey: string | undefined,
  ): Promise<Record<string, unknown>> {
    const key = this.idempotency.requireKey(idempotencyKey);
    const requestHash = hashSelfOrderCreateRequest(dto);
    const replayed = await this.idempotency.replayExistingOrder(
      user.id,
      key,
      requestHash,
    );
    if (replayed) {
      return replayed;
    }

    const target = await this.gate.resolveOrderTarget(user, dto);
    const priced = await this.pricingService.priceItems(
      target.storeId,
      dto.items,
    );

    try {
      const { response } = await this.persistOrder(user, {
        key,
        dto,
        target,
        priced,
        orderNo: createSelfOrderNo(),
      });
      return response;
    } catch (error) {
      const replay = await this.idempotency.replayAfterFailure(
        error,
        user.id,
        key,
        requestHash,
      );
      if (replay) {
        return replay;
      }
      throw error;
    }
  }

  /**
   * 本地购物车服务端计价（只读）：只过下单门禁与权威定价，不做库存预检与扣减、
   * 不扣减新客额度、不写订单 / 明细 / 幂等表。
   */
  async quoteCart(
    user: AuthenticatedUser,
    dto: CreateSelfOrderDto,
  ): Promise<QuoteSelfOrderResponseDto> {
    const target = await this.gate.resolveOrderTarget(user, dto);
    const priced = await this.pricingService.priceItems(
      target.storeId,
      dto.items,
    );
    return {
      itemTotalAmount: priced.itemTotalAmount,
      payableAmount: priced.payableAmount,
      items: priced.items.map((item) => ({
        productId: item.productId,
        specOptionIds: item.specOptionIds,
        specNames: item.specNames,
        quantity: item.quantity,
        unitPriceAmount: item.salePrice,
        lineTotalAmount: item.salePrice * item.quantity,
      })),
    };
  }

  /**
   * 查询订单详情（带本人归属校验）。
   * verify=true 时先回微信侧核对并补落账，再读本地状态（支付结果未知时前端轮询使用）。
   */
  async findOwnedOrder(
    user: AuthenticatedUser,
    orderId: number,
    query?: ClubSelfOrderStatusQueryDto,
  ): Promise<Record<string, unknown>> {
    if (query?.verify === true) {
      await this.wechatVerifyService.verifyAndSettle(user.id, orderId);
    }

    const order = await this.prisma.selfOrder.findFirst({
      where: { id: orderId, clubUserId: user.id, deletedAt: null },
      select: SELF_ORDER_LIST_SELECT,
    });
    if (!order)
      throw new NotFoundException(
        clubSelfOrderingError(
          CLUB_SELF_ORDERING_ERROR_CODE.RESOURCE_ORDER_NOT_FOUND,
          '订单不存在',
        ),
      );
    return toSelfOrderResponse(order);
  }

  /** C 端「我的自助订单」：当前门店 + 当前用户 + 已支付已入账订单，游标分页只读。 */
  async listMyOrders(
    user: AuthenticatedUser,
    query: ListMySelfOrdersQueryDto,
  ): Promise<{
    items: Record<string, unknown>[];
    nextCursor: string | null;
    hasMore: boolean;
  }> {
    const context = await this.currentStoreContext.requireCurrentContext(user);
    const plan = planMySelfOrders(user.id, context.store.id, query);
    const rows = await this.prisma.selfOrder.findMany({
      where: plan.where,
      orderBy: plan.orderBy,
      take: plan.limit + 1,
      select: SELF_ORDER_LIST_SELECT,
    });
    const hasMore = rows.length > plan.limit;
    const pageRows = hasMore ? rows.slice(0, plan.limit) : rows;
    const labels = await loadSelfOrderSpaceLabels(
      this.prisma,
      pageRows.map((row) => row.spaceId),
    );
    return buildSelfOrderListPage(rows, plan.limit, labels);
  }

  /**
   * 事务内建单：占位抢占 → 加锁预检可用库存 → 订单落库 → 新客额度扣减 → 幂等置成功。
   * 任一步失败整笔回滚；此阶段不入房账、不扣库存。
   */
  private async persistOrder(
    user: AuthenticatedUser,
    creation: SelfOrderCreation,
  ): Promise<{ response: Record<string, unknown>; orderId: number }> {
    return this.prisma.$transaction(async (tx) => {
      await this.idempotency.reserveRecord(tx, user.id, creation);
      await assertSelfOrderStockAvailable(
        tx,
        creation.target.storeId,
        creation.priced.items,
      );

      const order = await tx.selfOrder.create({
        data: buildSelfOrderCreateData(user.id, creation),
        select: SELF_ORDER_LIST_SELECT,
      });

      await this.gate.consumeNewCustomerQuota(tx, creation.target, user);

      const response = toSelfOrderResponse(order);
      await this.idempotency.markSucceeded(tx, user.id, {
        key: creation.key,
        orderId: order.id,
        response,
      });
      return { response, orderId: order.id };
    });
  }
}
