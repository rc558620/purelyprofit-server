// 门店作废会员卡事务：行锁 → 占用检查 → 条件更新终态 → 写 void 审计流水
//
// 并发口径（与 member-card-adjust.writer.ts 的差异说明）：
// 调次只需「条件更新 + 影响行数裁决」就能防超扣；作废不行——
// 时长卡开台**不碰 member_cards 行**（perUseTimes = 0 直接返回），
// 预扣确认也只改流水不改卡状态，因此「先查占用再更新」在 READ COMMITTED 下
// 会漏掉并发开台 / 结账。必须先对卡行加排他锁（FOR UPDATE），
// 让「作废」与「开台建台 / 结账核销」在同一张卡上串行化：
// - 作废先拿到锁：开台的卡可用性校验与预扣条件更新都会看到 voided 而失败回滚；
// - 开台 / 结账先拿到锁：作废等待其提交后再查占用，必然看到活动场次或 pending 预扣。
//
// 语义红线：作废是权益终止，**不是退款**。本事务不触碰 member_card_orders 任何字段，
// 不写 refund 流水，不改 usedTimes / remainTimes（保留历史使用事实供审计）。
import { BadRequestException, ConflictException } from '@nestjs/common';
import type { MemberCard, Prisma } from '@prisma/client';
import {
  MEMBER_CARD_VOIDABLE_STATUS_VALUES,
  type MemberCardStatusValue,
} from './member-card.constants';

/** 一次作废的落库上下文（卡快照已在事务外完成权限校验） */
export interface VoidCardWriteContext {
  card: MemberCard;
  /** 必填作废原因，写入审计流水 remark */
  reason: string;
  operatorStaffId: number | null;
  operatorName: string | null;
  /** 客户端幂等键：同一张卡的同一键只落一条作废流水 */
  requestId: string | null;
}

/** 作废结果：voided = 本次真正落库；idempotent = 幂等重放（此前已成功） */
export type VoidCardOutcome = 'voided' | 'idempotent';

/**
 * 重复作废的统一文案。
 *
 * 事务外快速判定与事务内锁后复核共用同一条消息，避免两处措辞漂移
 * 导致前端按消息分支时出现「同一原因两种提示」。
 */
export const MEMBER_CARD_ALREADY_VOIDED_MESSAGE =
  '该会员卡已作废，请勿重复操作';

/** 状态 → 不可作废的中文原因（终态与资金态必须给出可理解提示） */
const VOID_REJECT_REASONS: Partial<Record<MemberCardStatusValue, string>> = {
  voided: MEMBER_CARD_ALREADY_VOIDED_MESSAGE,
  refunded: '该会员卡已退款，不能再作废',
};

/** 活动场次占用提示：作废不得让进行中的场次失去卡依据 */
const ACTIVE_SESSION_CONFLICT_MESSAGE =
  '该会员卡正在被未结账的空间场次使用，请先完成对应场次结账后再作废';

/** 未释放预扣提示：pending reserve 仍占用次数，作废会让账实不符 */
const PENDING_RESERVE_CONFLICT_MESSAGE =
  '该会员卡存在开台未结账的预扣占用，请先完成对应场次结账后再作废';

/**
 * 对持卡行加排他锁，串行化「作废」与「开台 / 结账」。
 *
 * 只锁单行且不读业务字段：锁本身是唯一目的，状态仍由后续条件更新裁决，
 * 避免「锁内读到旧快照」与「条件更新」两套口径并存。
 */
async function lockCardRow(
  tx: Prisma.TransactionClient,
  cardId: number,
  storeId: number,
): Promise<void> {
  await tx.$queryRaw<Array<{ id: number }>>`
    SELECT id FROM member_cards WHERE id = ${cardId} AND store_id = ${storeId} FOR UPDATE
  `;
}

/** 是否存在以本卡开台且尚未结账的场次 */
async function hasActiveSession(
  tx: Prisma.TransactionClient,
  cardId: number,
): Promise<boolean> {
  const session = await tx.spaceSession.findFirst({
    where: { activeCardId: cardId, status: 'active' },
    select: { id: true },
  });
  return session !== null;
}

/** 是否存在未释放（pending）的开台预扣流水 */
async function hasPendingReserve(
  tx: Prisma.TransactionClient,
  cardId: number,
): Promise<boolean> {
  const pending = await tx.memberCardTransaction.findFirst({
    where: { cardId, changeType: 'reserve', status: 'pending' },
    select: { id: true },
  });
  return pending !== null;
}

/**
 * 执行作废。返回本次是否真正落库。
 *
 * 幂等重放语义：同一 requestId 的上一次作废已成功（写成功但响应丢失后重试），
 * 条件更新会命中 0 行，此时按「已作废且幂等键命中」返回 idempotent，
 * 不再写第二条流水；未携带幂等键或键不匹配时按重复作废抛 409。
 */
export async function applyCardVoid(
  tx: Prisma.TransactionClient,
  context: VoidCardWriteContext,
): Promise<VoidCardOutcome> {
  const { card } = context;

  await lockCardRow(tx, card.id, card.storeId);

  // 锁后重读：事务外的快照可能已被并发作废 / 退款 / 调次改过
  const current = await tx.memberCard.findUnique({
    where: { id: card.id },
    select: { status: true, orderId: true, remainTimes: true },
  });
  if (!current) {
    throw new ConflictException('会员卡不存在或已被删除，请刷新后重试');
  }

  if (current.status === 'voided') {
    return resolveIdempotentReplay(tx, card.id, context.requestId);
  }

  const rejectReason = VOID_REJECT_REASONS[current.status];
  if (rejectReason) {
    throw new ConflictException(rejectReason);
  }

  if (await hasActiveSession(tx, card.id)) {
    throw new ConflictException(ACTIVE_SESSION_CONFLICT_MESSAGE);
  }
  if (await hasPendingReserve(tx, card.id)) {
    throw new ConflictException(PENDING_RESERVE_CONFLICT_MESSAGE);
  }

  // 条件更新：状态必须仍在可作废白名单内，命中 0 行说明被并发抢占
  const updated = await tx.memberCard.updateMany({
    where: {
      id: card.id,
      storeId: card.storeId,
      status: { in: [...MEMBER_CARD_VOIDABLE_STATUS_VALUES] },
    },
    data: { status: 'voided' },
  });
  if (updated.count !== 1) {
    throw new ConflictException('会员卡状态已变更，请刷新后重试');
  }

  // 审计流水：deltaTimes 恒为 0（作废不改变已用 / 剩余次数），
  // beforeTimes / afterTimes 如实记录作废瞬间的余次，保留历史使用事实
  await tx.memberCardTransaction.create({
    data: {
      storeId: card.storeId,
      cardId: card.id,
      changeType: 'void',
      status: 'done',
      deltaTimes: 0,
      beforeTimes: current.remainTimes,
      afterTimes: current.remainTimes,
      relatedOrderId: current.orderId,
      operatorType: 'cashier',
      operatorStaffId: context.operatorStaffId,
      operatorName: context.operatorName,
      remark: context.reason,
      requestId: context.requestId,
    },
  });

  return 'voided';
}

/**
 * 幂等重放裁决：卡已作废时，只有「携带的幂等键确实是本卡作废流水的键」
 * 才按幂等成功返回；否则是真实的重复作废，必须报错而不是静默成功。
 */
async function resolveIdempotentReplay(
  tx: Prisma.TransactionClient,
  cardId: number,
  requestId: string | null,
): Promise<VoidCardOutcome> {
  if (requestId === null) {
    throw new ConflictException(VOID_REJECT_REASONS.voided);
  }

  const existing = await tx.memberCardTransaction.findFirst({
    where: { cardId, changeType: 'void', requestId },
    select: { id: true },
  });
  if (!existing) {
    throw new ConflictException(VOID_REJECT_REASONS.voided);
  }

  return 'idempotent';
}

/**
 * 作废前置校验（事务外，用于尽早给出可理解错误）。
 *
 * 状态矩阵在事务内还会再校验一次（锁后重读），这里只是把明显的非法输入
 * 挡在事务之外，避免为必然失败的请求开事务。
 */
export function assertCardVoidable(status: MemberCardStatusValue): void {
  if (status === 'voided') {
    throw new ConflictException(VOID_REJECT_REASONS.voided);
  }
  if (!MEMBER_CARD_VOIDABLE_STATUS_VALUES.includes(status)) {
    throw new BadRequestException(
      VOID_REJECT_REASONS[status] ?? '当前会员卡状态不允许作废',
    );
  }
}
