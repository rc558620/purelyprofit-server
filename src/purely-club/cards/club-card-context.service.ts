/**
 * C 端购卡链路的上下文解析：当前门店的可售卡模板、本人顾客档案、卡归属校验。
 *
 * 越权边界全在这里：
 * - 卡模板必须属于**当前门店**且未下架未删除，不接受跨店 ID；
 * - 顾客档案必须锚定「当前登录者本人的 clubUserId」，手机号降级匹配也
 *   只认 `clubUserId IS NULL` 的历史无主档案（与团购券下单同一口径）。
 */
import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { CLUB_CARD_ERROR_CODE, clubCardError } from './club-cards.errors';
import type { MemberCardKind, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  buildClubMemberDisplayName,
  getDisplayPhone,
} from '../../purely-profit/auth/auth.utils';
import type { ClubCurrentContext } from '../stores/club-stores.types';
import {
  CLUB_CARD_CUSTOMER_NOT_FOUND_MESSAGE,
  CLUB_CARD_PLAN_LIST_MAX_LIMIT,
  CLUB_CARD_PLAN_NOT_FOUND_MESSAGE,
  CLUB_CARD_STORE_CHANGED_MESSAGE,
} from './club-cards.constants';

/**
 * 购卡页档位投影：与 `toPlanView` 的入参逐字段对应。
 *
 * 模板表还有 perUseTimes / usableSpaceTypes / usableWeekdays / maxGuestPerUse
 * 等「开台核销规则」列，C 端购卡页一个都不展示，由核销链路自行读取，
 * 因此不属于本投影。
 */
const CLUB_CARD_PLAN_LIST_SELECT = {
  id: true,
  kind: true,
  name: true,
  price: true,
  originalPrice: true,
  validDays: true,
  totalTimes: true,
} as const satisfies Prisma.MemberCardPlanSelect;

/** 购卡页档位记录（= 上述投影的查询返回类型） */
export type ClubCardPlanListRecord = Prisma.MemberCardPlanGetPayload<{
  select: typeof CLUB_CARD_PLAN_LIST_SELECT;
}>;

/**
 * 单张模板上下文投影：下单只需「身份 + 单价 + 限购」，其余规则列由落账链路读取。
 */
const CLUB_CARD_PLAN_CONTEXT_SELECT = {
  id: true,
  kind: true,
  name: true,
  price: true,
  purchaseLimit: true,
} as const satisfies Prisma.MemberCardPlanSelect;

/** 单张模板上下文记录（= 上述投影的查询返回类型） */
export type ClubCardPlanContextRecord = Prisma.MemberCardPlanGetPayload<{
  select: typeof CLUB_CARD_PLAN_CONTEXT_SELECT;
}>;

/** 本人顾客档案摘要（下单落库与快照用） */
export interface ClubCardCustomerSnapshot {
  id: number;
  /** 储值余额（分）：余额支付前置校验用，不允许前端自行判断 */
  balanceFen: number;
  /** 顾客姓名快照：昵称优先，否则按手机号派生展示名 */
  guestName: string | null;
  /** 顾客手机号快照：占位手机号不留存 */
  guestPhone: string | null;
}

/** 可售卡模板 + 所属门店名 */
export interface ClubCardPlanContext {
  plan: ClubCardPlanContextRecord;
  storeName: string;
}

@Injectable()
export class ClubCardContextService {
  private readonly logger = new Logger(ClubCardContextService.name);

  constructor(private readonly prisma: PrismaService) {}

  /** 校验请求里的门店与当前门店一致（防止切换门店后旧页面继续下单） */
  assertStoreMatches(
    currentContext: ClubCurrentContext,
    storeId?: number,
  ): void {
    if (storeId !== undefined && storeId !== currentContext.store.id) {
      throw new BadRequestException(
        clubCardError(
          CLUB_CARD_ERROR_CODE.RULE_STORE_CHANGED,
          CLUB_CARD_STORE_CHANGED_MESSAGE,
        ),
      );
    }
  }

  /** 当前门店可购卡模板列表（上架 + 未删除；可按卡类型筛选） */
  async listAvailablePlans(params: {
    storeId: number;
    kind?: MemberCardKind;
  }): Promise<ClubCardPlanListRecord[]> {
    const plans = await this.prisma.memberCardPlan.findMany({
      where: {
        storeId: params.storeId,
        isActive: true,
        deletedAt: null,
        ...(params.kind ? { kind: params.kind } : {}),
      },
      // 价格升序：购卡页 Tab 内按档位从低到高，排序在 SQL 侧完成避免内存抖动
      orderBy: [{ price: 'asc' }, { id: 'asc' }],
      // 兜底上限：业务依据见 CLUB_CARD_PLAN_LIST_MAX_LIMIT 的注释
      take: CLUB_CARD_PLAN_LIST_MAX_LIMIT,
      select: CLUB_CARD_PLAN_LIST_SELECT,
    });

    // 命中上限说明门店档位数据异常（远超正常个位数档位），留痕便于排查而非静默截断
    if (plans.length >= CLUB_CARD_PLAN_LIST_MAX_LIMIT) {
      this.logger.warn(
        `[club-cards] 门店 ${params.storeId} 上架卡模板达到上限 ${CLUB_CARD_PLAN_LIST_MAX_LIMIT}，购卡页已按价格升序截断`,
      );
    }
    return plans;
  }

  /** 当前门店的单张可购卡模板 */
  async resolvePlan(
    currentContext: ClubCurrentContext,
    planId: number,
  ): Promise<ClubCardPlanContext> {
    const plan = await this.prisma.memberCardPlan.findFirst({
      where: {
        id: planId,
        storeId: currentContext.store.id,
        isActive: true,
        deletedAt: null,
      },
      select: CLUB_CARD_PLAN_CONTEXT_SELECT,
    });

    if (!plan) {
      throw new NotFoundException(
        clubCardError(
          CLUB_CARD_ERROR_CODE.RESOURCE_PLAN_NOT_FOUND,
          CLUB_CARD_PLAN_NOT_FOUND_MESSAGE,
        ),
      );
    }

    return { plan, storeName: currentContext.store.name };
  }

  /**
   * 定位**当前登录者本人**在当前门店的顾客档案。
   *
   * 两步顺序不可颠倒（与团购券下单一致）：
   * 1. (storeId, clubUserId) 权威锚点；
   * 2. 锚点落空才按手机号降级，且必须限定 clubUserId 为 null，
   *    否则可能把同店同号的他人档案（及其余额 / 卡包）当成自己的。
   */
  async resolveOwnCustomer(
    currentContext: ClubCurrentContext,
  ): Promise<ClubCardCustomerSnapshot> {
    const storeId = currentContext.store.id;
    const clubUserId = currentContext.user.id;

    const bound = await this.prisma.marketingCustomer.findFirst({
      where: { storeId, clubUserId, deletedAt: null },
      select: { id: true, balance: true },
    });

    const customer =
      bound ??
      (await this.prisma.marketingCustomer.findFirst({
        where: {
          storeId,
          phone: currentContext.user.phone,
          clubUserId: null,
          deletedAt: null,
        },
        select: { id: true, balance: true },
      }));

    if (!customer) {
      throw new NotFoundException(
        clubCardError(
          CLUB_CARD_ERROR_CODE.RESOURCE_CUSTOMER_NOT_FOUND,
          CLUB_CARD_CUSTOMER_NOT_FOUND_MESSAGE,
        ),
      );
    }

    const phone = currentContext.user.phone ?? '';
    return {
      id: customer.id,
      balanceFen: customer.balance,
      guestName: buildClubMemberDisplayName(phone, currentContext.user.name),
      guestPhone: getDisplayPhone(phone) || null,
    };
  }

  /**
   * 当前登录者本人名下的全部顾客档案 ID（跨门店）。
   *
   * 卡包是「我的卡」而不是「本店我买的卡」：用户可能在 A 店买卡、B 店查看，
   * 因此按 clubUserId 聚合所有门店的档案；不含手机号降级匹配——
   * 无主档案无法证明归属，不能因为同号就把别人的卡放进我的卡包。
   */
  async resolveOwnCustomerIds(clubUserId: number): Promise<number[]> {
    const customers = await this.prisma.marketingCustomer.findMany({
      where: { clubUserId, deletedAt: null },
      select: { id: true },
    });
    return customers.map((item) => item.id);
  }

  /** 门店名映射（卡包跨门店，需按 storeId 回查名称） */
  async resolveStoreNames(storeIds: number[]): Promise<Map<number, string>> {
    const uniqueIds = [...new Set(storeIds)];
    if (uniqueIds.length === 0) {
      return new Map();
    }

    const stores = await this.prisma.store.findMany({
      where: { id: { in: uniqueIds } },
      select: { id: true, name: true },
    });
    return new Map(stores.map((store) => [store.id, store.name]));
  }

  /** 购卡笔数（每人限购用）：已退款/已作废不计入，已过期与已用尽仍计入累计持有 */
  async countOwnedCards(
    tx: Prisma.TransactionClient | PrismaService,
    params: { customerId: number; planId: number },
  ): Promise<number> {
    return tx.memberCard.count({
      where: {
        customerId: params.customerId,
        planId: params.planId,
        status: { notIn: ['refunded', 'voided'] },
      },
    });
  }
}
