// 团购券订单支付服务：创建订单草稿（JSAPI 下单 / 余额直接结算）→ 委托支付确认落账
//
// 职责边界：本文件只负责**下单编排**——幂等闸门、草稿落库、失败回滚与复用。
// 「算价与支付意图」在 ClubVoucherOrderDraftService，
// 「支付成功落账」在 ClubVoucherOrderSettlementService。
// 对外方法签名保持不变，controller / 回调 / 队列调用点零改动。
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
} from '@nestjs/common';
import {
  CLUB_VOUCHER_ERROR_CODE,
  clubVoucherError,
} from './club-voucher-orders.errors';
import {
  CLUB_VOUCHER_INTENT_TERMINATED_MESSAGE,
  CLUB_VOUCHER_PRODUCT_NOT_FOUND_MESSAGE,
  CLUB_VOUCHER_QUOTE_CHANGED_MESSAGE,
  CLUB_VOUCHER_STOCK_NOT_ENOUGH_MESSAGE,
} from './club-voucher-orders.constants';
import { Prisma } from '@prisma/client';
import { PrismaService, TX_TIMEOUT_MEDIUM } from '../../prisma/prisma.service';
import type { ClubCurrentContext } from '../stores/club-stores.types';
import { ClubOrderIdempotencyService } from '../shared/club-order-idempotency.service';
import { ClubVoucherOrderDraftService } from './club-voucher-order-draft.service';
import { assertVoucherOrderQuoteVersion } from './club-voucher-order-quote.helper';
import type {
  VoucherOrderDraftPlan,
  VoucherOrderDraftPreparation,
} from './club-voucher-order-draft.service';
import { buildVoucherOrderCreateInput } from './club-voucher-order-payment.helper';
import type {
  ClubVoucherOrderDraftView,
  VoucherOrderCollectionIdentity,
} from './club-voucher-order-payment.types';
import { ClubVoucherOrderSettlementService } from './club-voucher-order-settlement.service';
import { ClubWechatTransactionService } from '../payments/club-wechat-transaction.service';
import { deductPointsForSettlement } from '../orders/club-order-settlement-points.utils';
import { releaseUnpaidVoucherByOrderNo } from './club-voucher-unpaid-release.helper';
import type {
  ClubVoucherOrderResponseDto,
  CreateClubVoucherOrderDto,
} from './dto/club-voucher-order.dto';

/** 团购券订单的幂等作用域（与服务购买订单区分开） */
const VOUCHER_ORDER_IDEMPOTENCY_SCOPE = 'club:voucher-order:create';

/** 团购券下单意图状态：处理中 / 已建单 / 已终止 */
const INTENT_STATUS_ACTIVE = 'active';
const INTENT_STATUS_COMPLETED = 'completed';
const INTENT_STATUS_TERMINATED = 'terminated';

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
      const existing = await this.findReusableOrder(
        currentContext.user.id,
        idempotency,
      );
      if (existing) {
        return existing;
      }
      // 幂等意图持久化在数据库：已终止的直接拒绝；已完成但订单未命中的按处理中拒绝
      const prepared = await this.prepareIntent(
        currentContext.user.id,
        idempotency,
      );
      if (prepared) {
        return prepared;
      }
    }

    const plan = await this.draftService.prepare(currentContext, dto);
    // prepare 已校验一次；这里对真实草稿再兜底校验（未携带 quoteVersion 的旧草稿直接拒绝）
    if (plan.draft.quoteVersion !== undefined) {
      assertVoucherOrderQuoteVersion(dto.quoteVersion, plan.draft.quoteVersion);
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

  /**
   * 保证幂等意图记录存在且处于 active：用于下单请求开始阶段。
   *
   * - 记录不存在：创建 active 记录；
   * - 已 terminated：拒绝（旧意图已被终止）；
   * - 已 completed：复查订单并复用（并发同键请求已落单），查不到按处理中拒绝。
   */
  private async prepareIntent(
    userId: number,
    idempotency: string,
  ): Promise<ClubVoucherOrderResponseDto | null> {
    const intent = await this.prisma.clubVoucherOrderIntent.upsert({
      where: {
        userId_idempotencyKey: { userId, idempotencyKey: idempotency },
      },
      create: {
        userId,
        idempotencyKey: idempotency,
        status: INTENT_STATUS_ACTIVE,
      },
      update: {},
      select: { status: true },
    });
    if (intent.status === INTENT_STATUS_TERMINATED) {
      throw this.buildIntentTerminatedError();
    }
    if (intent.status === INTENT_STATUS_COMPLETED) {
      const existing = await this.findReusableOrder(userId, idempotency);
      if (existing) {
        return existing;
      }
      throw new ConflictException(
        clubVoucherError(
          CLUB_VOUCHER_ERROR_CODE.STATUS_ORDER_PROCESSING,
          '订单正在处理，请稍后在订单列表查看',
        ),
      );
    }
    return null;
  }

  /** 旧购买意图已终止的业务异常 */
  private buildIntentTerminatedError(): ConflictException {
    return new ConflictException(
      clubVoucherError(
        CLUB_VOUCHER_ERROR_CODE.RULE_INTENT_TERMINATED,
        CLUB_VOUCHER_INTENT_TERMINATED_MESSAGE,
      ),
    );
  }

  /**
   * 终止旧购买意图：在同一事务内锁定该幂等意图记录并置为 terminated。
   *
   * 与建单事务更新同一条意图记录互斥：
   * - 建单事务先持有记录锁：终止事务等待其提交，随后看到订单存在返回原单；
   * - 终止事务先置 terminated：建单事务在预占库存前就失败回滚，不会占住库存；
   * - 无订单且无进行中建单：返回 terminated=true，迟到的旧请求不能再建单/扣款。
   */
  async terminateOrderIntent(
    userId: number,
    idempotencyKey?: string,
  ): Promise<{
    found: boolean;
    terminated: boolean;
    orderNo?: string;
    status?: string;
  }> {
    const normalized = this.idempotencyService.normalizeKey(idempotencyKey);
    if (!normalized) {
      return { found: false, terminated: false };
    }

    return this.prisma.$transaction(
      async (tx) => {
        const existing = await tx.clubVoucherOrder.findFirst({
          where: { userId, idempotencyKey: normalized },
          select: { orderNo: true, status: true },
        });
        if (existing) {
          return {
            found: true,
            terminated: false,
            orderNo: existing.orderNo,
            status: existing.status,
          };
        }

        // 无记录时直接写入 terminated；已有记录时由下方条件更新尝试抢占
        await tx.clubVoucherOrderIntent.createMany({
          data: [
            {
              userId,
              idempotencyKey: normalized,
              status: INTENT_STATUS_TERMINATED,
            },
          ],
          skipDuplicates: true,
        });
        await tx.clubVoucherOrderIntent.updateMany({
          where: {
            userId,
            idempotencyKey: normalized,
            status: INTENT_STATUS_ACTIVE,
          },
          data: { status: INTENT_STATUS_TERMINATED },
        });

        // 等待持锁的建单事务提交/回滚后复查：已落单则返回原单，不误报 terminated
        const order = await tx.clubVoucherOrder.findFirst({
          where: { userId, idempotencyKey: normalized },
          select: { orderNo: true, status: true },
        });
        if (order) {
          return {
            found: true,
            terminated: false,
            orderNo: order.orderNo,
            status: order.status,
          };
        }

        const intent = await tx.clubVoucherOrderIntent.findUnique({
          where: {
            userId_idempotencyKey: { userId, idempotencyKey: normalized },
          },
          select: { status: true },
        });
        if (intent?.status === INTENT_STATUS_TERMINATED) {
          return { found: false, terminated: true };
        }
        return { found: false, terminated: false };
      },
      { timeout: TX_TIMEOUT_MEDIUM },
    );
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
    const order = await this.findReusableOrder(userId, normalized);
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
    const occupied = await this.findReusableOrder(userId, idempotency);
    if (occupied) {
      return occupied;
    }
    throw new ConflictException(
      clubVoucherError(
        CLUB_VOUCHER_ERROR_CODE.STATUS_ORDER_PROCESSING,
        '订单正在处理，请稍后在订单列表查看',
      ),
    );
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
        plan.draft,
        idempotency,
        plan.collectionIdentity,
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
      if (idempotency && this.isUniqueConstraintError(error)) {
        const duplicated = await this.findReusableOrder(
          currentContext.user.id,
          idempotency,
        );
        if (duplicated) {
          return duplicated;
        }
      }

      // 余额/零元结算失败：扣款事务已回滚，钱没扣、券没出，
      // 必须立刻释放建单时预占的库存与积分，不能等 30 分钟的过期扫描
      // （最后一件库存会被白占半小时）。
      // 释放本身带「仍是 unpaid」条件：即使异常发生在提交之后，也不会误释放已付款订单。
      if (createdOrderId !== null && settleImmediately) {
        await this.releaseAfterSettlementFailure(plan.draft.orderNo);
      }

      // 建单失败必须释放幂等占位，否则用户 15 分钟内用同一个键重试只会被 409 拦住
      if (idempotency) {
        await this.releaseIdempotency(currentContext.user.id, idempotency);
      }
      throw error;
    }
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

  /**
   * 订单落库与额度扣减必须在同一事务：扣不到额度（并发下被别人抢走最后一个）就回滚，
   * 保证「服务的新客数」严格等于「扣掉的额度」。老客在扣减处直接放行。
   * 余额结算刻意留在事务外——它自带事务且要发实时通知。
   *
   * 库存同理：建单即在同一事务内原子预留（条件扣减），扣不到就整单回滚。
   * 这样「最后一张券」只可能有一笔订单建成，不会再出现两笔都付款成功、
   * 后一笔在支付回调里因缺货永远拿不到券。
   */
  private createOrderRecord(
    currentContext: ClubCurrentContext,
    draft: VoucherOrderDraftPreparation,
    idempotency: string | null,
    collectionIdentity: VoucherOrderCollectionIdentity | null,
  ): Promise<{ id: number }> {
    return this.prisma.$transaction(
      async (tx) => {
        // 先锁定/消费幂等意图记录：与 terminateOrderIntent 的事务互斥。
        // 必须在任何库存/积分预占之前执行——若旧意图已终止，直接抛错让整单回滚，
        // 不预占库存；若建单事务先拿到记录锁，终止事务会等本事务提交后再读订单。
        if (idempotency) {
          const claimed = await tx.clubVoucherOrderIntent.updateMany({
            where: {
              userId: currentContext.user.id,
              idempotencyKey: idempotency,
              status: INTENT_STATUS_ACTIVE,
            },
            data: {
              status: INTENT_STATUS_COMPLETED,
              orderNo: draft.orderNo,
            },
          });
          if (claimed.count !== 1) {
            const intent = await tx.clubVoucherOrderIntent.findUnique({
              where: {
                userId_idempotencyKey: {
                  userId: currentContext.user.id,
                  idempotencyKey: idempotency,
                },
              },
              select: { status: true },
            });
            if (intent?.status === INTENT_STATUS_TERMINATED) {
              throw this.buildIntentTerminatedError();
            }
            throw new ConflictException(
              clubVoucherError(
                CLUB_VOUCHER_ERROR_CODE.STATUS_ORDER_PROCESSING,
                '订单正在处理，请稍后在订单列表查看',
              ),
            );
          }
        }

        const order = await tx.clubVoucherOrder.create({
          data: {
            ...buildVoucherOrderCreateInput({
              orderNo: draft.orderNo,
              storeId: draft.context.store.id,
              userId: currentContext.user.id,
              customerId: draft.context.customer.id,
              product: draft.context.product,
              guestName: draft.guestName,
              guestPhone: draft.guestPhone,
              quantity: draft.quantity,
              personCount: draft.personCount,
              remark: draft.remark,
              pricing: draft.pricing,
              breakdownItems: draft.breakdownItems,
              paymentMethod: draft.paymentMethod,
              collectionIdentity,
              packageSnapshot: draft.context.product.packageSnapshot ?? null,
              spacePackageSnapshot:
                draft.context.product.spacePackageSnapshot ?? null,
              pricingBasisSnapshot: draft.pricingBasisSnapshot ?? null,
            }),
            // 幂等键随单落库，(user_id, idempotency_key) 唯一键是并发兜底
            idempotencyKey: idempotency,
            // 未支付前该数量视为「已预留」，落账消费、超时回补
            stockReservedQuantity: draft.quantity,
          },
          select: { id: true },
        });

        await this.reserveStock(tx, draft);

        // 积分抵扣与库存同口径：建单即原子预占。
        // 改造前积分到落账才扣，两笔未支付订单可以各自用同一份积分算价，
        // 第二笔付钱后落账因积分不足回滚 —— 钱收了却拿不到券。
        await this.reservePoints(tx, draft, order.id);

        await this.quotaConsume(tx, currentContext, draft);

        return order;
      },
      { timeout: TX_TIMEOUT_MEDIUM },
    );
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

  /**
   * 原子预留库存：`stock >= 数量`、商品仍上架且套餐版本/售价与报价一致
   * 全部写进同一条条件 UPDATE，并发下只有一单能抢到最后一件；
   * 条件不满足时按实际原因抛业务异常让整个事务回滚。
   */
  private async reserveStock(
    tx: Prisma.TransactionClient,
    draft: VoucherOrderDraftPreparation,
  ): Promise<void> {
    const product = draft.context.product;
    const reserved = await tx.marketingProduct.updateMany({
      where: {
        id: product.id,
        storeId: draft.context.store.id,
        isActive: true,
        price: product.price,
        packageVersion: product.packageVersion,
        stock: { gte: draft.quantity },
      },
      data: { stock: { decrement: draft.quantity } },
    });
    if (reserved.count === 1) {
      return;
    }

    const current = await tx.marketingProduct.findUnique({
      where: { id: product.id },
      select: {
        isActive: true,
        packageVersion: true,
        price: true,
        stock: true,
      },
    });
    if (!current || !current.isActive) {
      throw new BadRequestException(
        clubVoucherError(
          CLUB_VOUCHER_ERROR_CODE.RESOURCE_PRODUCT_NOT_FOUND,
          CLUB_VOUCHER_PRODUCT_NOT_FOUND_MESSAGE,
        ),
      );
    }
    if (
      current.packageVersion !== product.packageVersion ||
      current.price !== product.price
    ) {
      throw new BadRequestException(
        clubVoucherError(
          CLUB_VOUCHER_ERROR_CODE.RULE_QUOTE_CHANGED,
          CLUB_VOUCHER_QUOTE_CHANGED_MESSAGE,
        ),
      );
    }
    throw new BadRequestException(
      clubVoucherError(
        CLUB_VOUCHER_ERROR_CODE.RULE_STOCK_NOT_ENOUGH,
        CLUB_VOUCHER_STOCK_NOT_ENOUGH_MESSAGE,
      ),
    );
  }

  /**
   * 原子预占积分：条件扣减 + 流水 + 预占标记，与建单同事务。
   *
   * 扣不到（并发下被别人先花掉）就整单回滚 —— 订单、库存预留、新客额度一并撤销，
   * 用户在**建单阶段**就看到「积分不足」，不会出现「付了钱落账失败」。
   * 落账侧据此标记跳过二次扣减（见 ClubVoucherOrderSettlementService）。
   */
  private async reservePoints(
    tx: Prisma.TransactionClient,
    draft: VoucherOrderDraftPreparation,
    orderId: number,
  ): Promise<void> {
    const pointsUsed = draft.pricing.pointsUsed;
    if (pointsUsed <= 0) {
      return;
    }

    await deductPointsForSettlement(
      tx,
      {
        storeId: draft.context.store.id,
        description: draft.context.product.name,
        paidAmountFen: draft.pricing.paidAmountFen,
      },
      draft.context.customer.id,
      pointsUsed,
    );

    await tx.clubVoucherOrder.update({
      where: { id: orderId },
      data: { pointsReservedAt: new Date() },
    });
  }

  /** 新客额度扣减：与订单落库同事务，扣不到就整单回滚 */
  private quotaConsume(
    tx: Prisma.TransactionClient,
    currentContext: ClubCurrentContext,
    draft: VoucherOrderDraftPreparation,
  ): Promise<void> {
    return this.draftService.consumeQuotaWithinTransaction(
      tx,
      draft.context.store.id,
      currentContext.user.id,
      currentContext.user.phone || null,
    );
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

  /**
   * 按幂等键找已创建的订单并组装复用响应。
   *
   * 复用响应刻意不带支付参数：微信同一 out_trade_no 不能重复下单，
   * 前端拿到 reused=true 时应当引导用户去订单列表继续支付或查看，
   * 而不是再次调起收银台。
   */
  private async findReusableOrder(
    userId: number,
    idempotencyKey: string,
  ): Promise<ClubVoucherOrderResponseDto | null> {
    const order = await this.prisma.clubVoucherOrder.findFirst({
      where: { userId, idempotencyKey },
      select: {
        orderNo: true,
        status: true,
        paidAmountFen: true,
        voucherCode: true,
      },
    });

    if (!order) {
      return null;
    }

    return {
      id: order.orderNo,
      orderNo: order.orderNo,
      voucherCode: order.voucherCode ?? undefined,
      status: order.status,
      amountFen: order.paidAmountFen,
      reused: true,
    };
  }

  /** 是否命中唯一约束（P2002）：并发重复提交的唯一兜底信号 */
  private isUniqueConstraintError(error: unknown): boolean {
    return (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002'
    );
  }
}
