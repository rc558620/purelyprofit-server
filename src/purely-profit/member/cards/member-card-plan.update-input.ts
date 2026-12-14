// 编辑入参 → Prisma update data，以及「已售卡仍在读取的权益字段是否被改动」的判定
import type { MemberCardPlan, Prisma } from '@prisma/client';
import { Money } from '../../../shared/money.utils';
import type { UpdateMemberCardPlanDto } from './dto/member-card-plan.dto';
import { assertOriginalPriceNotLessThanPrice } from './member-card-plan.errors';
import {
  assertPerUseTimesWithinTotal,
  resolveOriginalPriceFen,
  resolveUpdatedTotalTimes,
} from './member-card-plan.validators';

/**
 * 局部更新数据：未下发字段保持原值，显式下发 null 表示清空。
 * 卡类型切换时同步校正 totalTimes，避免出现「时长卡带总次数」的脏数据。
 */
export function buildMemberCardPlanUpdateData(
  plan: MemberCardPlan,
  dto: UpdateMemberCardPlanDto,
): Prisma.MemberCardPlanUpdateInput {
  const kind = dto.kind ?? plan.kind;
  const priceFen =
    dto.price === undefined
      ? plan.price
      : Money.fromInputYuan(dto.price).toDbCents();
  const originalPriceFen =
    dto.originalPrice === undefined
      ? plan.originalPrice
      : resolveOriginalPriceFen(dto.originalPrice);
  assertOriginalPriceNotLessThanPrice(priceFen, originalPriceFen);

  const name = dto.name?.trim();
  const totalTimes = resolveUpdatedTotalTimes(
    kind,
    dto.totalTimes,
    plan.totalTimes,
  );
  const perUseTimes = dto.perUseTimes ?? plan.perUseTimes;
  assertPerUseTimesWithinTotal(perUseTimes, totalTimes);

  return {
    ...(name !== undefined ? { name } : {}),
    ...(dto.kind !== undefined ? { kind: dto.kind } : {}),
    price: priceFen,
    originalPrice: originalPriceFen,
    ...(dto.validDays !== undefined ? { validDays: dto.validDays } : {}),
    totalTimes,
    perUseTimes,
    ...(dto.usableSpaceTypes !== undefined
      ? { usableSpaceTypes: dto.usableSpaceTypes }
      : {}),
    ...(dto.usableWeekdays !== undefined
      ? { usableWeekdays: dto.usableWeekdays }
      : {}),
    ...(dto.maxGuestPerUse !== undefined
      ? { maxGuestPerUse: dto.maxGuestPerUse }
      : {}),
    ...(dto.purchaseLimit !== undefined
      ? { purchaseLimit: dto.purchaseLimit }
      : {}),
    ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
  };
}

/** 本次更新是否触碰「已售卡仍在读取」的权益字段（数组按集合比较） */
export function isMemberCardPlanEntitlementChanged(
  plan: MemberCardPlan,
  dto: UpdateMemberCardPlanDto,
): boolean {
  const sameSet = (
    next: Array<string | number>,
    prev: Array<string | number>,
  ) => {
    if (next.length !== prev.length) {
      return false;
    }
    const left = [...next].sort();
    const right = [...prev].sort();
    return left.every((value, index) => value === right[index]);
  };

  return (
    (dto.kind !== undefined && dto.kind !== plan.kind) ||
    (dto.validDays !== undefined && dto.validDays !== plan.validDays) ||
    (dto.totalTimes !== undefined &&
      (dto.totalTimes ?? null) !== plan.totalTimes) ||
    (dto.perUseTimes !== undefined && dto.perUseTimes !== plan.perUseTimes) ||
    (dto.maxGuestPerUse !== undefined &&
      (dto.maxGuestPerUse ?? null) !== plan.maxGuestPerUse) ||
    (dto.usableSpaceTypes !== undefined &&
      !sameSet(dto.usableSpaceTypes, plan.usableSpaceTypes)) ||
    (dto.usableWeekdays !== undefined &&
      !sameSet(dto.usableWeekdays, plan.usableWeekdays))
  );
}
