// 购卡落账并发限购复核与重复支付告警：统一供落账事务、回调与安全关单调用
import { ConflictException, HttpException, Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AlertService } from '../../shared/alert/alert.service';
import { CLUB_CARD_ERROR_CODE, clubCardError } from './club-cards.errors';
import { CLUB_CARD_PURCHASE_LIMIT_MESSAGE_PREFIX } from './club-cards.constants';

export interface CardDuplicatePaymentInfo {
  orderNo: string;
  settledTransactionId: string | null;
  duplicateTransactionId: string;
}

/** 判断异常是否为购卡超限业务拒绝（错误码口径，不依赖中文文案） */
export function isClubCardPurchaseLimitError(error: unknown): boolean {
  if (!(error instanceof HttpException)) {
    return false;
  }
  const response = error.getResponse();
  return (
    typeof response === 'object' &&
    response !== null &&
    (response as Record<string, unknown>).code ===
      CLUB_CARD_ERROR_CODE.RULE_PURCHASE_LIMIT_EXCEEDED
  );
}

/**
 * 发卡事务内复核每人限购：按卡模板行排他锁串行化同模板的并发落账。
 *
 * 只在卡模板配置了 `purchaseLimit` 时加锁与计数，不限购模板零额外开销。
 * 计数口径：排除 `refunded` 与 `voided`；已过期/已用尽仍计入累计已购。
 * 抛错发生在 `updateMany` 抢占之后、扣余额与发卡之前，由事务整体回滚保证无副作用。
 */
export async function assertCardPurchaseLimitInTx(
  tx: Prisma.TransactionClient,
  order: { planId: number; customerId: number },
  purchaseLimit: number | null,
): Promise<void> {
  if (purchaseLimit === null) {
    return;
  }

  await tx.$queryRaw<Array<{ id: number }>>`
    SELECT id FROM member_card_plans WHERE id = ${order.planId} FOR UPDATE
  `;
  const currentPlan = await tx.memberCardPlan.findUnique({
    where: { id: order.planId },
    select: { purchaseLimit: true },
  });
  const limit = currentPlan?.purchaseLimit ?? null;
  if (limit === null) {
    return;
  }

  const owned = await tx.memberCard.count({
    where: {
      customerId: order.customerId,
      planId: order.planId,
      status: { notIn: ['refunded', 'voided'] },
    },
  });
  if (owned >= limit) {
    throw new ConflictException(
      clubCardError(
        CLUB_CARD_ERROR_CODE.RULE_PURCHASE_LIMIT_EXCEEDED,
        `${CLUB_CARD_PURCHASE_LIMIT_MESSAGE_PREFIX} ${limit} 张`,
      ),
    );
  }
}

/** 超限异常后补读订单号用于告警（失败时退回 id 标识，绝不抛出） */
export async function findOrderNoQuietly(
  prisma: PrismaService,
  orderId: number,
): Promise<string> {
  try {
    const order = await prisma.memberCardOrder.findUnique({
      where: { id: orderId },
      select: { orderNo: true },
    });
    return order?.orderNo ?? `id:${orderId}`;
  } catch {
    return `id:${orderId}`;
  }
}

/** 微信已扣款但落账因超限被拒绝：立即告警人工核对退款（重复触发按交易流水去重） */
export async function alertCardPurchaseLimitBlockedPayment(
  alertService: AlertService,
  info: { orderNo: string; transactionId?: string },
): Promise<void> {
  try {
    await alertService.send({
      level: 'error',
      title: '购卡订单超限购已扣款，需人工退款',
      content: `orderNo=${info.orderNo} transactionId=${info.transactionId ?? '-'} 落账触发限购保护已回滚，请到商户平台核对并原路退款`,
      suppressKey: `card-limit-paid:${info.orderNo}:${info.transactionId ?? 'unknown'}`,
    });
  } catch (error) {
    // 告警通道异常不能吞掉原业务拒绝异常
    new Logger('ClubCardPaymentGuard').warn(
      `限购超额告警发送失败 orderNo=${info.orderNo}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

/** 购卡重复支付告警（新交易流水与已落账流水不同）：失败不影响回调响应，按流水号去重 */
export async function alertCardDuplicatePayment(
  alertService: AlertService,
  logger: Logger,
  info: CardDuplicatePaymentInfo,
): Promise<void> {
  logger.error(
    `购卡订单重复支付：orderNo=${info.orderNo} 已落账流水=${info.settledTransactionId ?? '-'} 新支付流水=${info.duplicateTransactionId}`,
  );
  try {
    await alertService.send({
      level: 'error',
      title: '购卡订单重复支付，需人工退款',
      content: `orderNo=${info.orderNo}：已落账流水 ${info.settledTransactionId ?? '-'}，又收到另一笔支付成功流水 ${info.duplicateTransactionId}，请到商户平台核对并在原收款主体原路退款`,
      suppressKey: `card-duplicate-paid:${info.orderNo}:${info.duplicateTransactionId}`,
    });
  } catch (error) {
    logger.warn(
      `重复支付告警发送失败 orderNo=${info.orderNo}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}
