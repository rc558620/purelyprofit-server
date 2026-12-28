// 商家端会员卡模板业务：列表 / 新增 / 编辑 / 上下架 / 软删除
import { BadRequestException, Injectable } from '@nestjs/common';
import type { MemberCardPlan } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { Money } from '../../../shared/money.utils';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import { MarketingSharedService } from '../../marketing/marketing-shared.service';
import {
  buildMarketingPaginationMeta,
  resolveMarketingPagination,
} from '../../marketing/marketing.utils';
import type {
  CreateMemberCardPlanDto,
  UpdateMemberCardPlanDto,
} from './dto/member-card-plan.dto';
import type { ListMemberCardPlansQueryDto } from './dto/member-card-plan-query.dto';
import type { ToggleMemberCardPlanDto } from './dto/member-card-plan-toggle.dto';
import type {
  MemberCardPlanDto,
  MemberCardPlansResponseDto,
} from './dto/member-card-plan.response.dto';
import {
  assertOriginalPriceNotLessThanPrice,
  throwOnPlanWriteError,
} from './member-card-plan.errors';
import { mapMemberCardPlan } from './member-card-plan.mapper';
import {
  buildMemberCardPlanListWhere,
  ensureMemberCardPlanNameAvailable,
  findMemberCardPlanOrThrow,
  loadMemberCardPlanAggregates,
} from './member-card-plan.query';
import {
  buildMemberCardPlanUpdateData,
  isMemberCardPlanEntitlementChanged,
} from './member-card-plan.update-input';
import {
  assertPerUseTimesWithinTotal,
  resolveCreatedTotalTimes,
  resolveOriginalPriceFen,
} from './member-card-plan.validators';

/**
 * 卡模板编排层。
 *
 * 口径约定：
 * - 金额：DTO 入参为元，落库统一转分，出参再转回元（Money 是唯一换算入口）；
 * - 归属：模板属于门店，写操作按模板自身 storeId 做权限校验，不信任前端透传；
 * - 软删除：查询一律带 deletedAt: null，删除仅走 deletePlan 软删，不做物理删除；
 * - 派生字段：soldCount 不落库，读时按订单反查回填。
 */
@Injectable()
export class MemberCardPlansService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly marketingSharedService: MarketingSharedService,
  ) {}

  async listPlans(
    user: AuthenticatedUser,
    query: ListMemberCardPlansQueryDto,
  ): Promise<MemberCardPlansResponseDto> {
    const { page, skip, take } = resolveMarketingPagination(
      query.page,
      query.pageSize,
    );
    const storeId =
      await this.marketingSharedService.resolveMembershipManagedStoreId(
        user,
        query.storeId,
        'member-card:view',
      );

    if (storeId === null) {
      return { items: [], ...buildMarketingPaginationMeta(0, page, take) };
    }

    const where = buildMemberCardPlanListWhere(storeId, query);
    const [rows, total] = await Promise.all([
      this.prisma.memberCardPlan.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip,
        take,
      }),
      this.prisma.memberCardPlan.count({ where }),
    ]);

    const aggregates = await loadMemberCardPlanAggregates(
      this.prisma,
      storeId,
      rows.map((row) => row.id),
    );

    return {
      items: rows.map((row) =>
        mapMemberCardPlan(row, aggregates.get(row.id) ?? {}),
      ),
      ...buildMarketingPaginationMeta(total, page, take),
    };
  }

  async createPlan(
    user: AuthenticatedUser,
    storeId: number,
    dto: CreateMemberCardPlanDto,
  ): Promise<MemberCardPlanDto> {
    await this.marketingSharedService.ensureMarketingStoreAccess(
      user,
      storeId,
      'member-card:manage',
    );

    const name = dto.name.trim();
    const priceFen = Money.fromInputYuan(dto.price).toDbCents();
    const originalPriceFen = resolveOriginalPriceFen(dto.originalPrice);
    assertOriginalPriceNotLessThanPrice(priceFen, originalPriceFen);
    await ensureMemberCardPlanNameAvailable(this.prisma, storeId, name);

    const totalTimes = resolveCreatedTotalTimes(dto);
    const perUseTimes = dto.perUseTimes ?? 1;
    assertPerUseTimesWithinTotal(perUseTimes, totalTimes);

    const created = await this.runPlanWrite(() =>
      this.prisma.memberCardPlan.create({
        data: {
          storeId,
          name,
          kind: dto.kind,
          price: priceFen,
          originalPrice: originalPriceFen,
          validDays: dto.validDays,
          totalTimes,
          perUseTimes,
          usableSpaceTypes: dto.usableSpaceTypes ?? [],
          usableWeekdays: dto.usableWeekdays ?? [],
          maxGuestPerUse: dto.maxGuestPerUse ?? null,
          purchaseLimit: dto.purchaseLimit ?? null,
          isActive: dto.isActive ?? true,
        },
      }),
    );

    return this.toPlanDto(created);
  }

  async updatePlan(
    user: AuthenticatedUser,
    planId: number,
    dto: UpdateMemberCardPlanDto,
  ): Promise<MemberCardPlanDto> {
    const plan = await findMemberCardPlanOrThrow(this.prisma, planId);
    await this.marketingSharedService.ensureMarketingStoreAccess(
      user,
      plan.storeId,
      'member-card:manage',
    );

    const name = dto.name?.trim();
    if (name !== undefined && name !== plan.name) {
      await ensureMemberCardPlanNameAvailable(
        this.prisma,
        plan.storeId,
        name,
        plan.id,
      );
    }

    await this.assertEntitlementsUnchangedWhenSold(plan, dto);

    const updated = await this.runPlanWrite(() =>
      this.prisma.memberCardPlan.update({
        where: { id: plan.id },
        data: buildMemberCardPlanUpdateData(plan, dto),
      }),
    );

    return this.toPlanDto(updated);
  }

  async togglePlan(
    user: AuthenticatedUser,
    planId: number,
    dto: ToggleMemberCardPlanDto,
  ): Promise<MemberCardPlanDto> {
    const plan = await findMemberCardPlanOrThrow(this.prisma, planId);
    await this.marketingSharedService.ensureMarketingStoreAccess(
      user,
      plan.storeId,
      'member-card:manage',
    );

    const updated = await this.runPlanWrite(() =>
      this.prisma.memberCardPlan.update({
        where: { id: plan.id },
        data: { isActive: dto.isActive },
      }),
    );

    return this.toPlanDto(updated);
  }

  /**
   * 软删除卡模板：同时下架（isActive=false）并写入 deletedAt。
   *
   * 一致性与并发口径：
   * - 已售出的持卡、历史订单、核销流水一概不改：开台/结账运行时按 planId 读取软删行的
   *   权益规则（perUseTimes / 星期 / 人数 / 空间类型），老卡照常核销；展示走快照名；
   * - 存在 unpaid / pending 在途订单时抛 400 回滚，避免「模板已删、旧单随后支付又发新卡」；
   * - 事务内先执行带 deletedAt: null 条件的 update 抢占行锁，再统计在途单：并发重复删除时
   *   后到的 update 在行锁释放后因条件不再匹配抛 P2025（归一化为 404），并发重复删安全；
   * - 全程无远程调用、不触碰资金与卡表，任何异常抛出即由 Prisma 事务整体回滚。
   */
  async deletePlan(user: AuthenticatedUser, planId: number): Promise<void> {
    const plan = await findMemberCardPlanOrThrow(this.prisma, planId);
    await this.marketingSharedService.ensureMarketingStoreAccess(
      user,
      plan.storeId,
      'member-card:manage',
    );

    await this.runPlanWrite(() =>
      this.prisma.$transaction(async (tx) => {
        await tx.memberCardPlan.update({
          where: { id: plan.id, deletedAt: null },
          data: { isActive: false, deletedAt: new Date() },
        });

        const inFlightOrderCount = await tx.memberCardOrder.count({
          where: { planId: plan.id, status: { in: ['unpaid', 'pending'] } },
        });
        if (inFlightOrderCount > 0) {
          throw new BadRequestException(
            `该模板存在 ${inFlightOrderCount} 笔待支付或支付确认中的订单，请等待订单超时关闭或完成支付后再删除；如仅需停止售卖请使用下架`,
          );
        }
      }),
    );
  }

  private async toPlanDto(plan: MemberCardPlan): Promise<MemberCardPlanDto> {
    const aggregates = await loadMemberCardPlanAggregates(
      this.prisma,
      plan.storeId,
      [plan.id],
    );
    return mapMemberCardPlan(plan, aggregates.get(plan.id) ?? {});
  }

  /**
   * 已售卡 / 待支付订单存在时锁定权益配置。
   *
   * 发卡读取模板当前的有效天数 / 总次数，开台核销也实时读取模板的单次扣次
   * 与使用限制：一旦有卡或待支付订单，再改权益会让老卡被新规则限制、
   * 待支付订单拿到与下单时不同的权益。改名 / 改价 / 上下架不受影响。
   */
  private async assertEntitlementsUnchangedWhenSold(
    plan: MemberCardPlan,
    dto: UpdateMemberCardPlanDto,
  ): Promise<void> {
    if (!isMemberCardPlanEntitlementChanged(plan, dto)) {
      return;
    }

    const [cardCount, pendingOrderCount] = await Promise.all([
      this.prisma.memberCard.count({ where: { planId: plan.id } }),
      this.prisma.memberCardOrder.count({
        where: { planId: plan.id, status: { in: ['unpaid', 'pending'] } },
      }),
    ]);
    if (cardCount > 0 || pendingOrderCount > 0) {
      throw new BadRequestException(
        '该模板已有售出卡或待支付订单，权益配置不可修改；请新建模板后再下架旧模板',
      );
    }
  }

  /** 写操作统一错误出口：把 Prisma 约束错误归一化为业务异常 */
  private async runPlanWrite<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error: unknown) {
      throwOnPlanWriteError(error);
    }
  }
}
