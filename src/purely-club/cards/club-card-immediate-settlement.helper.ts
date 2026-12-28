// 建单后即时落账（余额 / 零元卡）的事务外编排与补偿：
// - 建单 memberCardOrder.create 与落账事务分离，落账失败时关闭仍为 unpaid 的废单；
// - 若落账实际已提交但响应/重读失败，按 paid 返回，避免前端误判失败重复扣余额。
import { Logger } from '@nestjs/common';
import type { MemberCardOrder } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import type { ClubWechatPaymentParamsDto } from '../orders/dto/club-order.dto';
import type { ClubCardImmediateSettlementService } from './club-card-immediate-settlement.service';
import type { ClubCardOrderReaderService } from './club-card-order-reader.service';
import { toOrderView } from './club-cards.mapper';
import type {
  ClubCardPaymentMethod,
  ClubMemberCardOrderView,
} from './club-cards.types';

const logger = new Logger('ClubCardImmediateSettlementHelper');

export interface SettleCreatedCardOrderOptions {
  prisma: PrismaService;
  readerService: ClubCardOrderReaderService;
  immediateSettlementService: ClubCardImmediateSettlementService;
  order: MemberCardOrder;
  priceFen: number;
  paymentMethod: ClubCardPaymentMethod;
  paymentParams?: ClubWechatPaymentParamsDto;
}

/** 执行即时落账并在异常/重读失败时做幂等补偿，保证已扣款发卡不返回假失败 */
export async function settleCreatedCardOrderNow(
  options: SettleCreatedCardOrderOptions,
): Promise<ClubMemberCardOrderView> {
  const { order, priceFen, paymentMethod, immediateSettlementService } =
    options;
  let immediate: { cardId: number | null } | null = null;
  try {
    immediate = await immediateSettlementService.settle(
      order,
      priceFen,
      paymentMethod,
    );
  } catch (error: unknown) {
    return recoverAfterSettleError(options, error);
  }

  if (!immediate) {
    return toOrderView({
      order,
      cardId: null,
      paymentParams: options.paymentParams,
    });
  }

  return buildSettledOrderView(options.readerService, order, immediate.cardId);
}

async function buildSettledOrderView(
  readerService: ClubCardOrderReaderService,
  order: MemberCardOrder,
  cardId: number | null,
): Promise<ClubMemberCardOrderView> {
  try {
    const paidOrder = await readerService.reloadOrder(order.id);
    const cardAggregate = await readerService.findCardAggregate(order.id);
    return toOrderView({
      order: paidOrder,
      cardId: cardId === null ? null : String(cardId),
      cardAggregate,
    });
  } catch (error: unknown) {
    logger.warn(
      `即时落账已成功但视图重读失败，按 paid 降级返回: orderId=${order.id}, reason=${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return toOrderView({
      order: { ...order, status: 'paid', paidAt: new Date() },
      cardId: cardId === null ? null : String(cardId),
      cardAggregate: { cardCount: cardId === null ? 0 : 1, voidedCardCount: 0 },
    });
  }
}

async function recoverAfterSettleError(
  options: SettleCreatedCardOrderOptions,
  originalError: unknown,
): Promise<ClubMemberCardOrderView> {
  const { prisma, readerService, order } = options;
  try {
    // 只关闭仍为 unpaid 的单据：若落账事务已提交为 paid，updateMany 不会覆盖已支付事实
    await prisma.memberCardOrder.updateMany({
      where: { id: order.id, status: 'unpaid' },
      data: { status: 'closed' },
    });
    const latest = await prisma.memberCardOrder.findUnique({
      where: { id: order.id },
    });
    if (latest?.status === 'paid') {
      const firstCardId = await readerService.findFirstCardId(order.id);
      const numericCardId = firstCardId === null ? null : Number(firstCardId);
      return buildSettledOrderView(
        readerService,
        latest,
        numericCardId !== null && Number.isInteger(numericCardId)
          ? numericCardId
          : null,
      );
    }
  } catch (compensateError: unknown) {
    logger.warn(
      `购单落账异常后的补偿核对失败 orderId=${order.id}: ${
        compensateError instanceof Error
          ? compensateError.message
          : String(compensateError)
      }`,
    );
  }
  throw originalError;
}
