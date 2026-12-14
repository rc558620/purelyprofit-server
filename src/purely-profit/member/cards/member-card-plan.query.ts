// 卡模板读侧查询：列表条件、按 id 取模板、名称占用校验、售卡聚合
import { ConflictException, NotFoundException } from '@nestjs/common';
import type { MemberCardPlan, Prisma } from '@prisma/client';
import type { PrismaService } from '../../../prisma/prisma.service';
import type { ListMemberCardPlansQueryDto } from './dto/member-card-plan-query.dto';
import type { MemberCardPlanAggregates } from './member-card-plan.mapper';

/** 列表筛选：门店 + 未删除，关键词按名称模糊匹配 */
export function buildMemberCardPlanListWhere(
  storeId: number,
  query: ListMemberCardPlansQueryDto,
): Prisma.MemberCardPlanWhereInput {
  const keyword = query.keyword?.trim();

  return {
    storeId,
    deletedAt: null,
    ...(query.kind ? { kind: query.kind } : {}),
    ...(query.isActive !== undefined ? { isActive: query.isActive } : {}),
    ...(keyword ? { name: { contains: keyword, mode: 'insensitive' } } : {}),
  };
}

/** 按 id 取未删除模板，不存在归一化为 404 */
export async function findMemberCardPlanOrThrow(
  prisma: PrismaService,
  planId: number,
): Promise<MemberCardPlan> {
  const plan = await prisma.memberCardPlan.findFirst({
    where: { id: planId, deletedAt: null },
  });
  if (!plan) {
    throw new NotFoundException('会员卡模板不存在');
  }

  return plan;
}

/** 同门店未删除模板名唯一：先查一次给出友好冲突，并发场景由 P2002 兜底 */
export async function ensureMemberCardPlanNameAvailable(
  prisma: PrismaService,
  storeId: number,
  name: string,
  excludePlanId?: number,
): Promise<void> {
  const duplicate = await prisma.memberCardPlan.findFirst({
    where: {
      storeId,
      name,
      deletedAt: null,
      ...(excludePlanId !== undefined ? { id: { not: excludePlanId } } : {}),
    },
    select: { id: true },
  });
  if (duplicate) {
    throw new ConflictException('同一门店下已存在同名会员卡模板');
  }
}

/** 派生聚合回填：soldCount 取已支付售卡订单的数量合计 */
export async function loadMemberCardPlanAggregates(
  prisma: PrismaService,
  storeId: number,
  planIds: number[],
): Promise<Map<number, MemberCardPlanAggregates>> {
  const aggregates = new Map<number, MemberCardPlanAggregates>();
  if (planIds.length === 0) {
    return aggregates;
  }

  const orderGroups = await prisma.memberCardOrder.groupBy({
    by: ['planId'],
    where: { storeId, planId: { in: planIds }, status: 'paid' },
    _sum: { quantity: true },
  });

  orderGroups.forEach((group) => {
    aggregates.set(group.planId, { soldCount: group._sum.quantity ?? 0 });
  });

  return aggregates;
}
