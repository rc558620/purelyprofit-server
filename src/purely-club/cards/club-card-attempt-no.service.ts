/**
 * 购卡单微信预下单尝试单号台账。
 *
 * 每次按需取参分配 `{orderNo}-P{nn}`，序号落 `member_card_orders.prepay_attempt_nos`，
 * Redis 集合只作为热缓存与历史未迁移单据的过渡补充。这样即使订单超过 Redis 15 分钟
 * TTL、Redis 重启清空，主动核对与安全关单仍能找齐全部真实下发过的微信商户单号。
 */
import { ConflictException, Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { ClubPrepayAttemptService } from '../payments/club-prepay-attempt.service';
import {
  buildPrepayOutTradeNo,
  MAX_PREPAY_ATTEMPT_SEQ,
  splitPrepayOutTradeNo,
} from '../payments/club-prepay-out-trade-no.util';
import { CLUB_CARD_ERROR_CODE, clubCardError } from './club-cards.errors';

/** 尝试单号所属基准单号与最大序号解析（忽略不属于本单的脏值） */
function resolveMaxAttemptSeq(
  baseOrderNo: string,
  attemptNos: Iterable<string>,
): number {
  let maxSeq = 0;
  for (const no of attemptNos) {
    const parts = splitPrepayOutTradeNo(no);
    if (parts.baseOrderNo === baseOrderNo && parts.attemptSeq !== null) {
      maxSeq = Math.max(maxSeq, parts.attemptSeq);
    }
  }
  return maxSeq;
}

/**
 * 组装回源核对 / 关单候选商户单号。
 *
 * 核对场景传 `limit` 限制尝试单号数量以保护微信查单配额，但无论是否截断，
 * 末尾都追加基准单号以覆盖历史 `prepay=true` 内联预下单；关单不传 `limit` 全量关闭。
 */
export function buildCardWechatOrderCandidates(
  attemptNos: readonly string[],
  baseOrderNo: string,
  limit?: number,
): string[] {
  const uniqueAttempts = Array.from(
    new Set(attemptNos.filter((no) => no !== baseOrderNo)),
  );
  const picked =
    limit === undefined ? uniqueAttempts : uniqueAttempts.slice(0, limit);
  return picked.includes(baseOrderNo) ? picked : [...picked, baseOrderNo];
}

@Injectable()
export class ClubCardAttemptNoService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly prepayAttemptService: ClubPrepayAttemptService,
  ) {}

  /**
   * 在卡行排他锁内分配下一个未用过的 `-P{nn}` 单号并落库。
   *
   * 同时参考迁移前仅存在 Redis 集合里的尝试单号，避免新旧链路切换时重号。
   * 返回的单号可安全交给 `ClubPrepayAttemptService` 走微信预下单。
   */
  async reserveAttemptNo(order: {
    id: number;
    orderNo: string;
  }): Promise<string> {
    const cachedAttemptNos =
      await this.prepayAttemptService.listAttemptOrderNos(order.orderNo);

    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw<Array<{ id: number }>>`
        SELECT id FROM member_card_orders WHERE id = ${order.id} FOR UPDATE
      `;
      const current = await tx.memberCardOrder.findUnique({
        where: { id: order.id },
        select: { prepayAttemptNos: true, status: true },
      });
      if (!current || current.status !== 'unpaid') {
        throw new ConflictException(
          clubCardError(
            CLUB_CARD_ERROR_CODE.STATUS_SETTLEMENT_NOT_ALLOWED,
            '订单当前状态不可发起支付',
          ),
        );
      }

      const maxSeq = resolveMaxAttemptSeq(order.orderNo, [
        ...current.prepayAttemptNos,
        ...cachedAttemptNos,
      ]);
      const nextSeq = maxSeq + 1;
      if (nextSeq > MAX_PREPAY_ATTEMPT_SEQ) {
        throw new ConflictException(
          clubCardError(
            CLUB_CARD_ERROR_CODE.STATUS_PAYMENT_ATTEMPT_EXHAUSTED,
            '支付尝试次数过多，请重新下单',
          ),
        );
      }

      const merchantPaymentNo = buildPrepayOutTradeNo(order.orderNo, nextSeq);
      await tx.memberCardOrder.update({
        where: { id: order.id },
        data: { prepayAttemptNos: { push: merchantPaymentNo } },
      });
      return merchantPaymentNo;
    });
  }

  /**
   * 合并库内持久化尝试单号与 Redis 热缓存（新下发的在前），供核对与安全关单使用。
   */
  async listAllAttemptOrderNos(order: {
    orderNo: string;
    prepayAttemptNos?: string[];
  }): Promise<string[]> {
    const cached = await this.prepayAttemptService.listAttemptOrderNos(
      order.orderNo,
    );
    const persistedNewestFirst = [...(order.prepayAttemptNos ?? [])].reverse();
    return Array.from(new Set([...persistedNewestFirst, ...cached])).filter(
      (no) => no !== order.orderNo,
    );
  }
}
