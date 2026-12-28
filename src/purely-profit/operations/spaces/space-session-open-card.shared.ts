import { BadRequestException, ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import {
  assertMemberCardUsable,
  type UsableMemberCardSnapshot,
} from './space-session-card.shared';
import type { OpenSessionSpaceContext } from './space-session-open-create.shared';
import type { NormalizedOpenSessionPayload } from './space-sessions.types';

/**
 * 对持卡行加排他锁，串行化「开台核销」与「门店作废」。
 *
 * 为什么必须加锁：次数卡的预扣走带 status = active 的条件更新，作废提交后
 * 预扣会命中 0 行而回滚；但**时长卡不扣次**（perUseTimes = 0 时
 * reserveMemberCardTimes 直接返回，不触碰 member_cards 行），
 * 只读校验在 READ COMMITTED 下读到的是作废提交前的 active 快照，
 * 于是会出现「卡已作废、场次仍绑定该卡成功开台」的竞态。
 * 加锁后：作废先提交则开台必然读到 voided 而失败；开台先提交则作废
 * 等待其提交后再查占用，必然看到活动场次而拒绝。
 *
 * 锁在只读校验之前获取，保证校验读到的就是最新已提交状态。
 */
const lockMemberCardRow = async (
  transaction: Prisma.TransactionClient,
  cardId: number,
  storeId: number,
): Promise<void> => {
  await transaction.$queryRaw<Array<{ id: number }>>`
    SELECT id FROM member_cards WHERE id = ${cardId} AND store_id = ${storeId} FOR UPDATE
  `;
};

/**
 * 解析开台会员卡快照：未使用会员卡返回 null，否则做只读可用性校验。
 *
 * 校验在事务内、建台之前完成——失败直接抛错且不落任何数据，
 * 避免「会话已建、卡不可用」这类需要补偿的中间态。
 */
export const resolveOpenSessionMemberCardSnapshot = async (
  transaction: Prisma.TransactionClient,
  space: OpenSessionSpaceContext,
  payload: NormalizedOpenSessionPayload,
): Promise<UsableMemberCardSnapshot | null> => {
  const { activeCardId, customerId } = payload;
  if (activeCardId === undefined) {
    return null;
  }
  if (customerId === undefined) {
    // ensureOpenSessionPayload 已在输入层拦截，此处防御根路径开台等旁路调用
    throw new BadRequestException('会员卡核销缺少会员信息，请重新识别会员');
  }

  // 先锁卡行再校验：作废卡（voided）与开台必须互斥，时长卡也必须被拦住
  await lockMemberCardRow(transaction, activeCardId, space.storeId);

  // 卡级活动占用校验：一张卡同一时刻至多绑定一个未结账场次。
  // 必须在持锁后查询——否则并发的另一台位开台可能在本校验通过后插入新场次；
  // 时长卡不扣次不改卡状态，仅靠卡行锁串行化无法阻止「1 张卡同时开 N 个台位」。
  const occupiedSession = await transaction.spaceSession.findFirst({
    where: { activeCardId, status: 'active' },
    select: { id: true },
  });
  if (occupiedSession) {
    throw new ConflictException(
      '该会员卡正在其他未结账的空间场次使用，请先结账后再开台',
    );
  }

  return assertMemberCardUsable(transaction, {
    storeId: space.storeId,
    customerId,
    cardId: activeCardId,
    spaceTypeId: space.type.id,
    spaceTypeName: space.type.name,
    ...(payload.guestCount !== undefined
      ? { guestCount: payload.guestCount }
      : {}),
  });
};
