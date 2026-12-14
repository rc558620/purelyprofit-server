// 卡模板字段规则校验：纯函数，不依赖 Prisma / Nest 注入
import { BadRequestException } from '@nestjs/common';
import { Money } from '../../../shared/money.utils';
import type { CreateMemberCardPlanDto } from './dto/member-card-plan.dto';
import {
  MEMBER_CARD_TIMES_KIND,
  type MemberCardKindValue,
} from './member-card-plan.constants';

/** 新建时的总次数：次数卡必填，时长卡不允许携带 */
export function resolveCreatedTotalTimes(
  dto: CreateMemberCardPlanDto,
): number | null {
  if (dto.kind === MEMBER_CARD_TIMES_KIND) {
    if (dto.totalTimes === undefined || dto.totalTimes === null) {
      throw new BadRequestException('次数卡必须填写总次数');
    }
    return dto.totalTimes;
  }

  if (dto.totalTimes !== undefined && dto.totalTimes !== null) {
    throw new BadRequestException('时长卡不支持填写总次数，请改用次数卡类型');
  }

  return null;
}

/** 编辑时的总次数：未下发沿用原值，切换卡类型后仍按新类型校验 */
export function resolveUpdatedTotalTimes(
  kind: MemberCardKindValue,
  next: number | null | undefined,
  current: number | null,
): number | null {
  if (kind === MEMBER_CARD_TIMES_KIND) {
    const totalTimes = next === undefined ? current : next;
    if (totalTimes === null) {
      throw new BadRequestException('次数卡必须填写总次数');
    }
    return totalTimes;
  }

  if (next !== undefined && next !== null) {
    throw new BadRequestException('时长卡不支持填写总次数，请改用次数卡类型');
  }

  return null;
}

/** 划线价入参（元）→ 分；未下发或显式清空返回 null */
export function resolveOriginalPriceFen(
  originalPrice?: number | null,
): number | null {
  if (originalPrice === undefined || originalPrice === null) {
    return null;
  }

  return Money.fromInputYuan(originalPrice).toDbCents();
}

/**
 * 次数卡：单次扣减不能超过总次数。
 * 否则发出的卡第一次开台就会因 remainTimes < perUseTimes 被拒绝，
 * 等于卖出一张自始不可用的卡。时长卡 totalTimes 为 null，不做关系校验。
 */
export function assertPerUseTimesWithinTotal(
  perUseTimes: number,
  totalTimes: number | null,
): void {
  if (totalTimes === null || perUseTimes <= totalTimes) {
    return;
  }
  throw new BadRequestException(
    `单次扣减次数（${perUseTimes}）不能超过总次数（${totalTimes}）`,
  );
}
