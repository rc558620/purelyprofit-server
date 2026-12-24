// 团购券订单支付服务：创建订单草稿（JSAPI 下单 / 余额直接结算）→ 委托支付确认落账
//
// 职责边界：本文件只负责**下单编排**——幂等闸门、草稿落库、失败回滚与复用。
// 「算价与支付意图」在 ClubVoucherOrderDraftService，
// 「支付成功落账」在 ClubVoucherOrderSettlementService，
// 「幂等意图读写」与「建单事务」分别在 intent / payment-create helper。
// 对外方法签名保持不变，controller / 回调 / 队列调用点零改动。
import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import type { ClubCurrentContext } from '../stores/club-stores.types';
import { ClubOrderIdempotencyService } from '../shared/club-order-idempotency.service';
import { ClubVoucherOrderDraftService } from './club-voucher-order-draft.service';
import { assertVoucherOrderQuoteVersion } from './club-voucher-order-quote.helper';
import type { VoucherOrderDraftPlan } from './club-voucher-order-draft.service';
import {
  buildVoucherOrderProcessingError,
  findReusableVoucherOrder,
  isVoucherOrderUniqueConstraintError,
  prepareVoucherOrderIntent,
  terminateVoucherOrderIntent,
  type VoucherOrderIntentTermination,
} from './club-voucher-order-intent.helper';
import { createVoucherOrderRecord } from './club-voucher-order-payment-create.helper';
import type { ClubVoucherOrderDraftView } from './club-voucher-order-payment.types';
import { ClubVoucherOrderSettlementService } from './club-voucher-order-settlement.service';
import { ClubWechatTransactionService } from '../payments/club-wechat-transaction.service';
import { releaseUnpaidVoucherByOrderNo } from './club-voucher-unpaid-release.helper';
import type {
  ClubVoucherOrderResponseDto,
  CreateClubVoucherOrderDto,
} from './dto/club-voucher-order.dto';

/** 团购券订单的幂等作用域（与服务购买订单区分开） */
const VOUCHER_ORDER_IDEMPOTENCY_SCOPE = 'club:voucher-order:create';

/** 落库失败时的恢复现场 */
interface PersistFailureState {
  createdOrderId: number | null;
  settleImmediately: boolean;
  error: unknown;
}

@Injectable()
export class ClubVoucherOrderPaymentService {
  private readonly logger = new Logger(ClubVoucherOrderPaymentService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly idempotencyService: ClubOrderIdempotencyService,
    private readonly draftService: ClubVoucherOrderDraftService,
    private readonly settlementService: ClubVoucherOrderSettlementService,
    private readonly clubWechatTransactionService: ClubWechatTransactionService,
  ) {}

  /** 创建团购券订单草稿：校验商品/算价 → JSAPI 下单 → 落库 unpaid */
  async createVoucherOrder(
    currentContext: ClubCurrentContext,
    dto: CreateClubVoucherOrderDto,
    idempotencyKey?: string,
  ): Promise<ClubVoucherOrderResponseDto> {
    const idempotency = this.idempotencyService.normalizeKey(idempotencyKey);

    // 重复提交（双击 / 网络重试）一律复用已建订单：团购券订单会扣库存与新客额度，
    // 同一笔意图绝不能再建一单。数据库 (user_id, idempotency_key) 唯一键是最终兜底，
    // 这里先查一次，绝大多数重复请求连算价与微信下单都不会走到。
    if (idempotency) {
      const existing = await findReusableVoucherOrder(
        this.prisma,
        currentContext.user.id,
        idempotency,
      );
      if (existing) {
        return existing;
      }
      // 幂等意图持久化在数据库：已终止的直接拒绝；已完成但订单未命中的按处理中拒绝
      const prepared = await prepareVoucherOrderIntent(
        this.prisma,
        currentContext.user.id,
        idempotency,
      );
      if (prepared) {
        return prepared;
      }
    }

    const plan = await this.draftService.prepare(currentContext, dto);
    // prepare 已校验一次；这里对真实草稿再兜底校验（套餐券未携带 quoteVersion 的旧草稿直接拒绝）
    if (plan.draft.quoteVersion !== undefined) {
      assertVoucherOrderQuoteVersion(
        dto.quoteVersion,
        plan.draft.quoteVersion,
        {
          required: plan.draft.quoteVersionRequired !== false,
        },
      );
    }

    // 并发双击：同一幂等键只允许一笔真正落库
    if (idempotency) {
      const occupied = await this.reserveIdempotency(
        currentContext.user.id,
        idempotency,
        plan.draft.orderNo,
      );
      if (occupied) {
        return occupied;
      }
    }

    return this.persistOrder(currentContext, plan, idempotency);
  }

  /** 用户端确认支付成功（开发态兜底）：闸门与落账由结算服务裁决 */
  confirmOrderPaid(
    currentContext: ClubCurrentContext,
    orderNo: string,
  ): Promise<ClubVoucherOrderDraftView> {
    return this.settlementService.confirmOrderPaid(currentContext, orderNo);
  }

  /** 微信回调确认支付成功：按订单号路由，校验金额后完成落账 */
  confirmOrderPaidByCallback(
    orderNo: string,
    params: { amountFen: number; transactionId?: string; paidAtMs?: number },
  ): Promise<ClubVoucherOrderDraftView> {
    return this.settlementService.confirmOrderPaidByCallback(orderNo, params);
  }

  /** 终止旧购买意图：在同一事务内锁定幂等意图记录并置为 terminated */
  async terminateOrderIntent(
    userId: number,
    idempotencyKey?: string,
  ): Promise<VoucherOrderIntentTermination> {
    const normalized = this.idempotencyService.normalizeKey(idempotencyKey);
    if (!normalized) {
      return { found: false, terminated: false };
    }

    return terminateVoucherOrderIntent(this.prisma, userId, normalized);
  }

  /** 按「用户 + 幂等键」只读查询已创建的订单（用于前端确认未确认购买意图的原单状态）。
   * 不创建订单、不触发算价；不存在时返回 null。
   */
  async findOrderByIdempotencyKey(
    userId: number,
    idempotencyKey?: string,
  ): Promise<{ orderNo: string; status: string } | null> {
    const normalized = this.idempotencyService.normalizeKey(idempotencyKey);
    if (!normalized) {
      return null;
    }
    const order = await findReusableVoucherOrder(
      this.prisma,
      userId,
      normalized,
    );
    return order ? { orderNo: order.orderNo, status: order.status } : null;
  }

  // ─── 幂等闸门 ─────────────────────────────────────────────────────────────

  /**
   * 占位幂等键。
   *
   * 返回非空表示「对方已占位且能查到订单」，直接复用；查不到则抛 409，
   * 让用户去订单列表确认，而不是再发一次下单。
   */
  private async reserveIdempotency(
    userId: number,
    idempotency: string,
    orderNo: string,
  ): Promise<ClubVoucherOrderResponseDto | null> {
    const occupiedOrderNo = await this.idempotencyService.reserve({
      scope: VOUCHER_ORDER_IDEMPOTENCY_SCOPE,
      userId,
      key: idempotency,
      orderNo,
    });
    if (!occupiedOrderNo || occupiedOrderNo === orderNo) {
      return null;
    }

    // 并发重复提交：对方已占位，优先返回对方那笔（已提交则能查到）
    const occupied = await findReusableVoucherOrder(
      this.prisma,
      userId,
      idempotency,
    );
    if (occupied) {
      return occupied;
    }
    throw buildVoucherOrderProcessingError();
  }

  /** 释放幂等占位；失败只会让对方多等一个 TTL，不影响已抛出的业务错误 */
  private async releaseIdempotency(
    userId: number,
    idempotency: string,
  ): Promise<void> {
    try {
      await this.idempotencyService.release({
        scope: VOUCHER_ORDER_IDEMPOTENCY_SCOPE,
        userId,
        key: idempotency,
      });
    } catch {
      // 吞掉即可：占位会随 TTL 自动过期
    }
  }

  // ─── 落库与复用 ───────────────────────────────────────────────────────────

  /** 落库 unpaid 草稿（含额度扣减），余额支付或零元订单则在同一请求内完成结算 */
  private async persistOrder(
    currentContext: ClubCurrentContext,
    plan: VoucherOrderDraftPlan,
    idempotency: string | null,
  ): Promise<ClubVoucherOrderResponseDto> {
    let createdOrderId: number | null = null;
    // 余额支付与零元订单无需等待微信收银台：建单后立即落账生成券码
    const settleImmediately =
      plan.draft.paymentMethod === 'balance' ||
      plan.draft.pricing.paidAmountFen <= 0;
    try {
      const created = await this.createOrderRecord(
        currentContext,
        plan,
        idempotency,
      );
      createdOrderId = created.id;

      // 余额/零元支付：同一请求内完成落账（扣余额 + 生成券码 + 扣库存 + 起算有效期）
      if (settleImmediately) {
        const view = await this.settlementService.completePayment(
          created.id,
          plan.draft.pricing.paidAmountFen,
        );
        return this.toPaidResponse(view);
      }

      return {
        id: plan.draft.orderNo,
        orderNo: plan.draft.orderNo,
        status: 'unpaid',
        amountFen: plan.draft.pricing.paidAmountFen,
        paymentParams: plan.paymentParams,
      };
    } catch (error) {
      return this.handlePersistFailure(currentContext, plan, idempotency, {
        createdOrderId,
        settleImmediately,
        error,
      });
    }
  }

  /** 落库失败后的回滚与复用：关微信预下单、返回并发原单、释放预留与幂等占位 */
  private async handlePersistFailure(
    currentContext: ClubCurrentContext,
    plan: VoucherOrderDraftPlan,
    idempotency: string | null,
    failure: PersistFailureState,
  ): Promise<ClubVoucherOrderResponseDto> {
    // 微信预下单已在 prepare 中发起：订单落库失败（库存/下架/版本变化等）时
    // 尽力关闭微信侧预下单，避免留下可支付的孤儿单
    if (plan.paymentParams) {
      await this.closeWechatPrepayQuietly(
        plan.draft.context.store.id,
        plan.draft.orderNo,
      );
    }

    // 唯一键兜底命中：说明并发的另一笔请求已经提交成功，直接返回它，
    // 不能把「重复提交」报成 500，也不能让用户看到两笔订单
    if (idempotency && isVoucherOrderUniqueConstraintError(failure.error)) {
      const duplicated = await findReusableVoucherOrder(
        this.prisma,
        currentContext.user.id,
        idempotency,
      );
      if (duplicated) {
        return duplicated;
      }
    }

    // 余额/零元结算失败：扣款事务已回滚，钱没扣、券没出，
    // 必须立刻释放建单时预占的库存与积分，不能等 30 分钟的过期扫描。
    if (failure.createdOrderId !== null && failure.settleImmediately) {
      await this.releaseAfterSettlementFailure(plan.draft.orderNo);
    }

    // 建单失败必须释放幂等占位，否则用户 15 分钟内用同一个键重试只会被 409 拦住
    if (idempotency) {
      await this.releaseIdempotency(currentContext.user.id, idempotency);
    }
    throw failure.error;
  }

  /**
   * 结算失败后的兜底释放：自身失败只告警，绝不能盖掉原始业务错误。
   *
   * 释放不了（DB 抖动）时订单仍是 unpaid 且预留未变，过期扫描会兜底。
   */
  private async releaseAfterSettlementFailure(orderNo: string): Promise<void> {
    try {
      const released = await releaseUnpaidVoucherByOrderNo(
        this.prisma,
        orderNo,
      );
      if (released) {
        this.logger.warn(
          `即时结算失败，已立即释放库存与积分预占: orderNo=${orderNo}`,
        );
      }
    } catch (error) {
      this.logger.error(
        `即时结算失败后释放预留也失败，等待过期扫描兜底: orderNo=${orderNo}, reason=${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /** 委托建单事务：幂等意图消费 + 订单落库 + 库存/积分/新客额度原子预占 */
  private createOrderRecord(
    currentContext: ClubCurrentContext,
    plan: VoucherOrderDraftPlan,
    idempotency: string | null,
  ): Promise<{ id: number }> {
    const draft = plan.draft;
    return createVoucherOrderRecord({
      prisma: this.prisma,
      currentContext,
      draft,
      idempotency,
      collectionIdentity: plan.collectionIdentity,
      consumeQuota: (tx) =>
        this.draftService.consumeQuotaWithinTransaction(
          tx,
          draft.context.store.id,
          currentContext.user.id,
          currentContext.user.phone || null,
        ),
    });
  }

  /**
   * 尽力关闭已发起的微信预下单；失败只告警不覆盖原始业务错误，
   * 未支付单仍有超时关单扫描兜底。
   */
  private async closeWechatPrepayQuietly(
    storeId: number,
    orderNo: string,
  ): Promise<void> {
    try {
      const result = await this.clubWechatTransactionService.closeOrder({
        storeId,
        orderNo,
      });
      if (result === 'paid') {
        this.logger.warn(
          `建单回滚时发现微信预下单已支付，需人工核对落账: orderNo=${orderNo}`,
        );
      }
    } catch (error) {
      this.logger.error(
        `建单回滚后关闭微信预下单失败，等待超时关单兜底: orderNo=${orderNo}, reason=${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /** 已落账订单 → 下单响应（余额支付直接返回券码） */
  private toPaidResponse(
    view: ClubVoucherOrderDraftView,
  ): ClubVoucherOrderResponseDto {
    return {
      id: view.id,
      orderNo: view.orderNo,
      voucherCode: view.voucherCode ?? undefined,
      status: view.status,
      amountFen: view.amountFen,
    };
  }
}
