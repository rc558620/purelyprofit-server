/**
 * C 端卡包查询：当前门店可购卡、我的卡包、卡详情。
 *
 * 读侧不含任何写操作，越权边界由 `ClubCardContextService` 收敛：
 * 卡包 / 卡详情只认「clubUserId 绑定到本人的顾客档案」，
 * 不做手机号降级，避免同号档案把别人的卡展示给我。
 */
import { Injectable, NotFoundException } from '@nestjs/common';
import { CLUB_CARD_ERROR_CODE, clubCardError } from './club-cards.errors';
import type { MemberCardKind, MemberCardStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import type { ClubCurrentContext } from '../stores/club-stores.types';
import { ClubCardContextService } from './club-card-context.service';
import {
  CLUB_CARD_LIST_DEFAULT_LIMIT,
  CLUB_CARD_LIST_MAX_LIMIT,
  CLUB_CARD_NOT_FOUND_MESSAGE,
  CLUB_CARD_USAGE_RECORD_LIMIT,
} from './club-cards.constants';
import { toCardView, toPlanView, toUsageRecordView } from './club-cards.mapper';
import type {
  ClubMemberCardListStatusValue,
  ClubMemberCardPageView,
  ClubMemberCardPlanListView,
  ClubMemberCardView,
} from './club-cards.types';
import type { ListClubCardsQueryDto } from './dto/club-cards.dto';
import {
  buildClubKeysetWhere,
  decodeClubCursor,
  encodeClubCursor,
  type ClubCursorKeySpec,
} from '../shared/club-keyset-cursor.util';

/**
 * 跨店本人资产只读上下文：只依赖登录用户身份，不读 `store`。
 * 未显式选店（多门店账号无 current store）时同样可安全查询本人卡包与卡详情。
 */
export type ClubCardOwnerContext = Pick<ClubCurrentContext, 'user'>;

/** 前端状态枚举 → 数据库枚举（exhausted 在前端叫 usedUp） */
const toDbCardStatus = (
  status: ClubMemberCardListStatusValue,
): MemberCardStatus => (status === 'usedUp' ? 'exhausted' : status);

const PENDING_RESERVE_FILTER = {
  changeType: 'reserve',
  status: 'pending',
} as const;

/**
 * C 端卡包状态筛选：与 `toCardView`「加回未确认预扣次数」的派生口径严格一致。
 * 未确认预扣只是锁定而非已消费，不计入「次数用尽」；B 端商家后台仍用共用的 buildMemberCardStatusWhere。
 */
const buildOwnerCardStatusWhere = (
  status: ClubMemberCardListStatusValue,
  now: Date,
): Prisma.MemberCardWhereInput => {
  if (status === 'usedUp') {
    return {
      OR: [
        { status: 'exhausted' },
        {
          status: 'active',
          kind: 'times',
          remainTimes: { lte: 0 },
          transactions: { none: PENDING_RESERVE_FILTER },
        },
      ],
    };
  }
  if (status === 'active' || status === 'expired') {
    const hasRemainingAfterReserve: Prisma.MemberCardWhereInput = {
      OR: [
        { kind: { not: 'times' } },
        { remainTimes: { gt: 0 } },
        { transactions: { some: PENDING_RESERVE_FILTER } },
      ],
    };
    if (status === 'active') {
      return {
        status: 'active',
        AND: [
          { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
          hasRemainingAfterReserve,
        ],
      };
    }
    // 展示优先级「次数用尽 > 已过期」：已过期筛选排除「加回预扣后仍<=0 判为用尽」的卡
    return {
      OR: [
        { status: 'expired' },
        {
          status: 'active',
          expiresAt: { lte: now },
          ...hasRemainingAfterReserve,
        },
      ],
    };
  }
  return { status: toDbCardStatus(status) };
};

/**
 * 卡包列表排序键：`createdAt` 不可变（办卡后不会被写操作刷新），
 * 因此游标位置恒定，翻页不漏不重；末级 id 由工具内置保证全序。
 */
const CARD_LIST_CURSOR_KEYS: ReadonlyArray<ClubCursorKeySpec> = [
  { field: 'createdAt', nullable: false },
];

/** 卡包列表排序（与 CARD_LIST_CURSOR_KEYS 同序：先 createdAt，再由 id 兜底） */
const CARD_LIST_ORDER_BY: Prisma.MemberCardOrderByWithRelationInput[] = [
  { createdAt: 'desc' },
  { id: 'desc' },
];

/**
 * 使用记录投影：详情页只消费这几列，操作人 / 操作来源 / 关联开台场次等
 * B 端审计列一律不拉，避免高频详情页产生无效回表与反序列化开销。
 */
const CARD_TRANSACTION_VIEW_SELECT = {
  id: true,
  storeId: true,
  changeType: true,
  status: true,
  deltaTimes: true,
  afterTimes: true,
  relatedSpaceNameSnapshot: true,
  relatedSaleOrderNo: true,
  remark: true,
  createdAt: true,
} as const satisfies Prisma.MemberCardTransactionSelect;

/** 卡视图字段白名单：列表与详情共用，避免读取不参与展示的快照/审计列 */
const CARD_VIEW_SELECT = {
  id: true,
  storeId: true,
  planId: true,
  cardNo: true,
  kind: true,
  nameSnapshot: true,
  status: true,
  startsAt: true,
  expiresAt: true,
  totalTimes: true,
  remainTimes: true,
  createdAt: true,
} satisfies Prisma.MemberCardSelect;

@Injectable()
export class ClubCardQueryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly contextService: ClubCardContextService,
  ) {}

  /** 当前门店可购卡模板（购卡页） */
  async listPlans(
    currentContext: ClubCurrentContext,
    query?: { kind?: MemberCardKind; storeId?: number },
  ): Promise<ClubMemberCardPlanListView> {
    this.contextService.assertStoreMatches(currentContext, query?.storeId);

    const plans = await this.contextService.listAvailablePlans({
      storeId: currentContext.store.id,
      kind: query?.kind,
    });

    // 前端契约是 `{ items }`（与 purelyClub cardService 一致），不是裸数组
    const items = plans.map((plan) =>
      toPlanView({
        id: plan.id,
        kind: plan.kind,
        name: plan.name,
        price: plan.price,
        originalPrice: plan.originalPrice,
        validDays: plan.validDays,
        totalTimes: plan.totalTimes,
        storeName: currentContext.store.name,
      }),
    );

    return { items };
  }

  /** 我的卡包（跨门店，按创建时间倒序；只按本人档案过滤，不依赖当前门店） */
  async listMyCards(
    currentContext: ClubCardOwnerContext,
    query?: ListClubCardsQueryDto,
  ): Promise<ClubMemberCardPageView> {
    // 是否统计总数：默认 true，与历史行为完全一致；翻页时前端可传 false 跳过 count
    const withTotal = query?.withTotal !== false;

    const customerIds = await this.contextService.resolveOwnCustomerIds(
      currentContext.user.id,
    );
    if (customerIds.length === 0) {
      return {
        items: [],
        nextCursor: null,
        total: withTotal ? 0 : null,
        hasMore: false,
      };
    }

    const limit = Math.min(
      query?.limit ?? CLUB_CARD_LIST_DEFAULT_LIMIT,
      CLUB_CARD_LIST_MAX_LIMIT,
    );
    // 状态派生与筛选共用同一时间基准，避免列表内不同卡片出现跨秒的状态跳变
    const now = new Date();
    const position = decodeClubCursor(query?.cursor, CARD_LIST_CURSOR_KEYS);

    // 状态与卡类型派生过滤（不含游标）供 total 复用；列表再追加游标条件
    const filters = this.buildListFilters(query?.status, query?.kind, now);
    const where: Prisma.MemberCardWhereInput = {
      customerId: { in: customerIds },
      AND: filters,
    };
    const pageWhere: Prisma.MemberCardWhereInput = position
      ? {
          customerId: { in: customerIds },
          AND: [
            ...filters,
            buildClubKeysetWhere<Prisma.MemberCardWhereInput>(
              CARD_LIST_CURSOR_KEYS,
              position,
            ),
          ],
        }
      : where;

    // 总数只用于展示参考，与当页数据并行发出：不再为两个只读查询独占一个事务连接。
    // count 不叠加游标条件，否则 total 会随翻页递减；
    // 翻页场景（withTotal=false）直接跳过这次 count，末页判定改由 hasMore 承担
    const [total, rows] = await Promise.all([
      withTotal ? this.prisma.memberCard.count({ where }) : Promise.resolve(0),
      this.prisma.memberCard.findMany({
        where: pageWhere,
        orderBy: CARD_LIST_ORDER_BY,
        // 多取一行判断是否还有下一页：游标由「本页最后一行」编码，末页直接给 null
        take: limit + 1,
        select: CARD_VIEW_SELECT,
      }),
    ]);

    const hasMore = rows.length > limit;
    const cards = rows.slice(0, limit);
    const [storeNames, pendingMap] = await Promise.all([
      this.contextService.resolveStoreNames(cards.map((card) => card.storeId)),
      this.loadPendingReservedTimesMap(cards.map((card) => card.id)),
    ]);

    return {
      items: cards.map((card) =>
        toCardView({
          card,
          storeName: storeNames.get(card.storeId) ?? '未知门店',
          now,
          pendingReservedTimes: pendingMap.get(card.id) ?? 0,
        }),
      ),
      nextCursor:
        hasMore && cards.length > 0
          ? encodeClubCursor(
              [cards[cards.length - 1].createdAt],
              cards[cards.length - 1].id,
            )
          : null,
      total: withTotal ? total : null,
      hasMore,
    };
  }

  /**
   * 卡包列表的筛选条件（不含归属与游标）。
   *
   * 状态派生（expired / exhausted）本身是 OR 结构；后续追加的游标条件（多级排序键）
   * 也是 OR——两者必须作为同一个 AND 数组的独立元素，直接 spread 会互相覆盖。
   */
  private buildListFilters(
    status: ClubMemberCardListStatusValue | undefined,
    kind: MemberCardKind | undefined,
    now: Date,
  ): Prisma.MemberCardWhereInput[] {
    // 已退款的卡不属于「我的卡包」：前端状态枚举也没有 refunded，
    // 不显式筛选时默认隐藏，按状态筛选时才放开。
    //
    // 作废卡（voided）**不隐藏**：它保留为不可用历史卡，会员需要能看到
    // 「这张卡为什么不能用了」，卡凭空消失会被当成系统丢数据。
    return [
      status
        ? buildOwnerCardStatusWhere(status, now)
        : { status: { not: 'refunded' } },
      // 卡类型筛选与状态条件并列放在 AND 数组内：游标条件与 count 自动继承同一口径
      ...(kind ? [{ kind }] : []),
    ];
  }

  /** 卡详情（含最近使用记录；只查本人名下卡，不依赖当前门店） */
  async getCardDetail(
    currentContext: ClubCardOwnerContext,
    cardId: number,
  ): Promise<ClubMemberCardView> {
    const customerIds = await this.contextService.resolveOwnCustomerIds(
      currentContext.user.id,
    );
    if (customerIds.length === 0) {
      throw new NotFoundException(
        clubCardError(
          CLUB_CARD_ERROR_CODE.RESOURCE_CARD_NOT_FOUND,
          CLUB_CARD_NOT_FOUND_MESSAGE,
        ),
      );
    }

    const card = await this.prisma.memberCard.findFirst({
      where: { id: cardId, customerId: { in: customerIds } },
      select: CARD_VIEW_SELECT,
    });
    if (!card) {
      throw new NotFoundException(
        clubCardError(
          CLUB_CARD_ERROR_CODE.RESOURCE_CARD_NOT_FOUND,
          CLUB_CARD_NOT_FOUND_MESSAGE,
        ),
      );
    }

    const [storeNames, transactions, pendingMap] = await Promise.all([
      this.contextService.resolveStoreNames([card.storeId]),
      this.prisma.memberCardTransaction.findMany({
        where: {
          cardId: card.id,
          // C 端使用记录只展示「已生效的权益变动」（status = done）：
          // - 排除 pending 预扣：开台未结账时不提前当成已核销，次数用尽徽标也不会与实际记录错位；
          // - 排除 cancelled 预扣与 release 释放回滚：避免取消开台后只见一条「+N 释放」而无对应扣减；
          // 真正消费的开台预扣在结账确认后变为 done，仍作为一条「开台核销」记录展示。
          status: 'done',
          changeType: { not: 'release' },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: CLUB_CARD_USAGE_RECORD_LIMIT,
        select: CARD_TRANSACTION_VIEW_SELECT,
      }),
      this.loadPendingReservedTimesMap([card.id]),
    ]);
    const storeName = storeNames.get(card.storeId) ?? '未知门店';

    return toCardView({
      card,
      storeName,
      now: new Date(),
      pendingReservedTimes: pendingMap.get(card.id) ?? 0,
      usageRecords: transactions.map((tx) =>
        toUsageRecordView({ tx, storeName }),
      ),
    });
  }

  /** 批量汇总各卡处于 pending 的开台预扣次数（deltaTimes 为负数，返回正整数绝对值供展示加回） */
  private async loadPendingReservedTimesMap(
    cardIds: readonly number[],
  ): Promise<Map<number, number>> {
    const map = new Map<number, number>();
    if (cardIds.length === 0) return map;

    const groups = await this.prisma.memberCardTransaction.groupBy({
      by: ['cardId'],
      where: { cardId: { in: [...cardIds] }, ...PENDING_RESERVE_FILTER },
      _sum: { deltaTimes: true },
    });
    for (const group of groups) {
      map.set(group.cardId, Math.abs(group._sum.deltaTimes ?? 0));
    }
    return map;
  }
}
