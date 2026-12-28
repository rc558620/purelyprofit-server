/**
 * 购卡订单落账事务：unpaid → pending（原子抢占）→ 建卡实例 + purchase 流水 → paid。
 *
 * 单独成服务的原因：
 * - 回调（ClubCardOrderService.confirmOrderPaidByCallback）、手动确认、
 *   回源核对三条入口必须走**同一段**事务逻辑，否则幂等闸门形同虚设；
 * - 事务与缓存失效是独立职责，和下单 / 查单的读写编排分开更好维护。
 */
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { CLUB_CARD_ERROR_CODE, clubCardError } from './club-cards.errors';
import { PrismaService, TX_TIMEOUT_MEDIUM } from '../../prisma/prisma.service';
import { CacheInvalidatorService } from '../../redis/invalidator';
import { AlertService } from '../../shared/alert/alert.service';
import { resolveCardExpiresAt } from '../../purely-profit/member/cards/member-card.utils';
import { assertClubPaymentAmountMatchesAllowZero } from '../payments/club-payments.utils';
import { buildCardNo } from './club-card-code.utils';
import { settleCardBalancePayment } from './club-card-balance-settlement.helper';
import {
  buildCardDrafts,
  buildCardTransactionDrafts,
} from './club-card-settlement-drafts.helper';
import {
  type ClubCardSettleBindContext,
  bindPurchasedCustomerToClubUser,
} from './club-card-customer-bind.helper';
import {
  type CardDuplicatePaymentInfo,
  alertCardDuplicatePayment,
  alertCardPurchaseLimitBlockedPayment,
  assertCardPurchaseLimitInTx,
  findOrderNoQuietly,
  isClubCardPurchaseLimitError,
} from './club-card-payment-guard.helper';
import {
  CLUB_CARD_ORDER_NOT_FOUND_MESSAGE,
  buildClubCardBalanceTransactionId,
} from './club-cards.constants';

/** 落账入参（回调 / 手动确认 / 微信侧核对统一结构） */
export interface ClubCardSettleParams {
  transactionId?: string;
  paidAtMs?: number;
  callbackReceivedAtMs?: number;
}

/** 落账结果：settled=false 表示幂等命中（订单此前已支付） */
export interface ClubCardSettleOutcome {
  settled: boolean;
  cardId: number | null;
  storeId: number;
}

/** 落账统一入参：微信链路带期望金额，余额支付以库内订单金额为准 */
interface ClubCardSettlementInput {
  orderId: number;
  /** 微信回调 / 手动确认携带的期望金额（分）；余额支付不传 */
  expectedAmountFen?: number;
  params?: ClubCardSettleParams;
  /** 余额支付：在同一事务内扣减储值余额并记消费流水 */
  viaBalance?: boolean;
}

/** 事务返回值：落账结果 + 补绑上下文（仅真实落账成功时非空） */
interface ClubCardSettlementTxResult {
  outcome: ClubCardSettleOutcome;
  bind: ClubCardSettleBindContext | null;
  duplicatePayment?: CardDuplicatePaymentInfo;
}

@Injectable()
export class ClubCardSettlementService {
  private readonly logger = new Logger(ClubCardSettlementService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly cacheInvalidatorService: CacheInvalidatorService,
    private readonly alertService: AlertService,
  ) {}

  /**
   * 执行落账（微信链路）。
   *
   * 幂等闸门：`updateMany({ where: { status: 'unpaid' } })` 等价于
   * 「当前读 + 行级写锁」——并发的第二笔会阻塞到第一笔提交后重新判定条件，
   * count=0 即说明已被结算。因此回调重投、手动确认双触发都只会发一次卡。
   */
  async settlePaidOrder(
    orderId: number,
    expectedAmountFen: number,
    params?: ClubCardSettleParams,
  ): Promise<ClubCardSettleOutcome> {
    return this.runSettlement({ orderId, expectedAmountFen, params });
  }

  /**
   * 余额支付落账：与微信落账共用同一段事务（抢占 → 发卡），
   * 区别只在事务内先扣减储值余额并记消费流水。
   *
   * 金额一律以库内订单为准：余额支付没有第三方对账金额可比，
   * 由扣款侧的条件更新（balance >= amount）保证不会扣成负数。
   */
  async settlePaidOrderByBalance(
    orderId: number,
  ): Promise<ClubCardSettleOutcome> {
    return this.runSettlement({ orderId, viaBalance: true });
  }

  /** 落账编排：事务提交后执行缓存失效、档案补绑与重复支付告警（远程告警不进事务） */
  private async runSettlement(
    input: ClubCardSettlementInput,
  ): Promise<ClubCardSettleOutcome> {
    try {
      const result = await this.runSettlementTx(input);
      if (result.outcome.settled && result.bind) {
        await this.cacheInvalidatorService.invalidateMarketingCustomerDerived(
          result.outcome.storeId,
        );
        await bindPurchasedCustomerToClubUser(
          this.prisma,
          this.logger,
          result.bind,
        );
      }
      if (result.duplicatePayment) {
        await alertCardDuplicatePayment(
          this.alertService,
          this.logger,
          result.duplicatePayment,
        );
      }
      return result.outcome;
    } catch (error: unknown) {
      if (input.viaBalance !== true && isClubCardPurchaseLimitError(error)) {
        await alertCardPurchaseLimitBlockedPayment(this.alertService, {
          orderNo: await findOrderNoQuietly(this.prisma, input.orderId),
          transactionId: input.params?.transactionId,
        });
      }
      throw error;
    }
  }

  /** 落账事务本体：微信 / 余额两条链路共用，避免幂等闸门出现第二份实现 */
  private async runSettlementTx(
    input: ClubCardSettlementInput,
  ): Promise<ClubCardSettlementTxResult> {
    const { orderId, expectedAmountFen, params } = input;
    return this.prisma.$transaction(
      async (tx): Promise<ClubCardSettlementTxResult> => {
        const order = await tx.memberCardOrder.findUnique({
          where: { id: orderId },
        });
        if (!order) {
          throw new NotFoundException(
            clubCardError(
              CLUB_CARD_ERROR_CODE.RESOURCE_ORDER_NOT_FOUND,
              CLUB_CARD_ORDER_NOT_FOUND_MESSAGE,
            ),
          );
        }
        // 零元卡（0 元购 / 赠送）金额为 0 属合法场景，
        // 必须用允许 0 元的版本，否则免费卡永远无法落账
        if (expectedAmountFen !== undefined) {
          assertClubPaymentAmountMatchesAllowZero(
            order.amount,
            expectedAmountFen,
          );
        }

        // 余额支付没有微信流水号，用固定前缀交易号留痕，对账侧可与真实流水区分
        const transactionId =
          params?.transactionId ??
          (input.viaBalance === true
            ? buildClubCardBalanceTransactionId(order.orderNo)
            : undefined);

        // 微信已核验/回调落账允许从 closed 恢复：历史只翻本地状态关掉的订单或极端竞态下，
        // 微信真实扣款事实优先于本地超时关闭；余额支付只允许 unpaid 抢占。
        const claimed = await tx.memberCardOrder.updateMany({
          where: {
            id: orderId,
            status:
              input.viaBalance === true
                ? 'unpaid'
                : { in: ['unpaid', 'closed'] },
          },
          data: {
            status: 'pending',
            ...(transactionId ? { transactionId } : {}),
            ...(params?.callbackReceivedAtMs
              ? { callbackReceivedAt: new Date(params.callbackReceivedAtMs) }
              : {}),
          },
        });

        if (claimed.count !== 1) {
          const current = await tx.memberCardOrder.findUnique({
            where: { id: orderId },
            select: {
              status: true,
              transactionId: true,
              cards: { select: { id: true }, orderBy: { id: 'asc' }, take: 1 },
            },
          });
          if (current?.status !== 'paid') {
            // 订单已取消或退款等非可支付状态收到回调：不能静默成功（钱收了没卡），
            // 抛出后由死信链路留下可人工退款的记录
            throw new ConflictException(
              clubCardError(
                CLUB_CARD_ERROR_CODE.STATUS_SETTLEMENT_NOT_ALLOWED,
                `购卡订单状态 ${current?.status ?? 'unknown'} 不允许落账`,
              ),
            );
          }
          return {
            outcome: {
              settled: false,
              cardId: current.cards[0]?.id ?? null,
              storeId: order.storeId,
            },
            bind: null,
            // 同一笔流水重投属正常幂等；不同流水号又打进来才是重复支付（两笔微信单同时被付）
            duplicatePayment:
              transactionId && current.transactionId !== transactionId
                ? {
                    orderNo: order.orderNo,
                    settledTransactionId: current.transactionId,
                    duplicateTransactionId: transactionId,
                  }
                : undefined,
          };
        }

        const plan = await tx.memberCardPlan.findUnique({
          where: { id: order.planId },
          select: { validDays: true, totalTimes: true, purchaseLimit: true },
        });
        if (!plan) {
          throw new BadRequestException(
            clubCardError(
              CLUB_CARD_ERROR_CODE.RESOURCE_PLAN_NOT_FOUND,
              '卡模板已不存在，无法发卡',
            ),
          );
        }
        // 并发限购兜底：卡模板行锁串行化复核，必须在扣余额/发卡之前抛错让事务回滚
        await assertCardPurchaseLimitInTx(tx, order, plan.purchaseLimit);

        // 余额支付：扣款必须与发卡同事务，避免「钱扣了没有卡」
        if (input.viaBalance === true) {
          await settleCardBalancePayment(tx, order, order.customerId);
        }

        const paidAt = params?.paidAtMs
          ? new Date(params.paidAtMs)
          : new Date();
        // 有效期从支付成功起算：用户先付款后到店，不能从下单时间开始跑。
        // 到期时间必须与商家端持卡口径一致（上海时区第 validDays 天 23:59:59.999），
        // 禁止用 UTC 直接加天数，否则同一档卡在两端会差最多一天
        const expiresAt = resolveCardExpiresAt(
          paidAt.getTime(),
          plan.validDays,
        );
        // 次数卡的 totalTimes 是发卡时的权威值；时长卡一律 null
        const totalTimes =
          order.kind === 'times' ? (plan.totalTimes ?? 0) : null;

        // 批量发卡：一次 createManyAndReturn 拿主键 + 一次 createMany 写流水，
        // DB 往返固定为 2 次，避免 quantity 较大时拉长事务持锁窗口。
        const cardDrafts = buildCardDrafts(
          order,
          paidAt,
          expiresAt,
          totalTimes,
        );
        const createdCards = cardDrafts.length
          ? await tx.memberCard.createManyAndReturn({
              data: cardDrafts,
              select: { id: true, cardNo: true },
            })
          : [];
        // createManyAndReturn 不保证返回顺序，统一用 cardNo 反查卡主键
        const cardIdByNo = new Map(
          createdCards.map((card) => [card.cardNo, card.id] as const),
        );
        const transactionDrafts = buildCardTransactionDrafts(
          cardDrafts,
          cardIdByNo,
          totalTimes,
        );

        if (transactionDrafts.length > 0) {
          await tx.memberCardTransaction.createMany({
            data: transactionDrafts,
          });
        }

        const firstCardId =
          cardIdByNo.get(buildCardNo(order.orderNo, 0)) ?? null;

        await tx.memberCardOrder.update({
          where: { id: orderId },
          data: {
            status: 'paid',
            paidAt,
            ...(params?.transactionId
              ? { transactionId: params.transactionId }
              : {}),
            ...(params?.callbackReceivedAtMs
              ? { callbackReceivedAt: new Date(params.callbackReceivedAtMs) }
              : {}),
          },
        });

        this.logger.log(
          `购卡订单支付成功: orderNo=${order.orderNo}, 发卡 ${order.quantity} 张, expiresAt=${expiresAt.toISOString()}`,
        );

        return {
          outcome: {
            settled: true,
            cardId: firstCardId,
            storeId: order.storeId,
          },
          bind: {
            orderNo: order.orderNo,
            storeId: order.storeId,
            customerId: order.customerId,
            clubUserId: order.clubUserId,
          },
        };
      },
      { timeout: TX_TIMEOUT_MEDIUM },
    );
  }
}
