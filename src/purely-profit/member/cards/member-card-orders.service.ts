// 商家端售卡订单只读业务：按门店分页列表（状态 / 来源 / 卡片处置筛选）
import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import { MarketingSharedService } from '../../marketing/marketing-shared.service';
import {
  buildMarketingPaginationMeta,
  resolveMarketingPagination,
} from '../../marketing/marketing.utils';
import type { ListMemberCardOrdersQueryDto } from './dto/member-card-order-query.dto';
import type { MemberCardOrdersResponseDto } from './dto/member-card-order.response.dto';
import type { MemberCardOrderVoidFilterValue } from './member-card.constants';
import { closeExpiredUnpaidOrders } from './member-card-order-expiry.writer';
import {
  mapMemberCardOrder,
  type MemberCardOrderCardAggregate,
} from './member-card-order.mapper';

/**
 * 售卡订单读操作编排层。
 *
 * 口径约定：
 * - 归属：订单属于门店，storeId 一律由访问控制解析（resolveMembershipManagedStoreId），
 *   不信任前端透传值；无可管理门店时返回空页而不是报错；
 * - 只读：本服务不写库，落账与建卡在办卡事务 / C 端支付回调链路内完成；
 * - 排序：createdAt 倒序 + id 倒序，与 (storeId, status, source, createdAt, id)
 *   复合索引一致，避免翻页时出现重复 / 漏行；
 * - 作废：**不写订单**。订单支付状态永远表示支付事实，卡片处置由
 *   cardCount / voidedCardCount / voidStatus 聚合表达，作废筛选也在
 *   member_cards 关系上完成，因此不会篡改支付状态、实付金额或交易号。
 */
@Injectable()
export class MemberCardOrdersService {
  private readonly logger = new Logger(MemberCardOrdersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly marketingSharedService: MarketingSharedService,
  ) {}

  async listOrders(
    user: AuthenticatedUser,
    query: ListMemberCardOrdersQueryDto,
  ): Promise<MemberCardOrdersResponseDto> {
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

    /*
     * 先做惰性关单再查列表：弃单（用户关闭微信收银台）会一直停在 unpaid，
     * 不关单就会永久占据「待支付」，商家看到一串永远不会成交的待办。
     * 只关闭「过期超过宽限期」的单据，给支付回调留出对账时间。
     */
    const closedCount = await closeExpiredUnpaidOrders(this.prisma, {
      storeId,
      now: new Date(),
    });
    if (closedCount > 0) {
      this.logger.log(
        `[会员卡订单] storeId=${storeId} 惰性关闭超时未支付订单 ${closedCount} 笔`,
      );
    }

    const where = this.buildListWhere(storeId, query);
    const [rows, total] = await Promise.all([
      this.prisma.memberCardOrder.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip,
        take,
      }),
      this.prisma.memberCardOrder.count({ where }),
    ]);

    const aggregates = await this.loadCardAggregates(rows.map((row) => row.id));

    return {
      items: rows.map((row) =>
        mapMemberCardOrder(
          row,
          aggregates.get(row.id) ?? { cardCount: 0, voidedCardCount: 0 },
        ),
      ),
      ...buildMarketingPaginationMeta(total, page, take),
    };
  }

  /**
   * 列表筛选条件：门店必带，状态 / 来源 / 卡片处置按需叠加（不传即全部）。
   *
   * 卡片处置筛选必须下推到数据库：若只过滤当前页，分页总数与翻页结果会
   * 出现「筛出 3 条但翻到第 2 页为空」这类错位。
   */
  private buildListWhere(
    storeId: number,
    query: ListMemberCardOrdersQueryDto,
  ): Prisma.MemberCardOrderWhereInput {
    return {
      storeId,
      ...(query.status ? { status: query.status } : {}),
      ...(query.source ? { source: query.source } : {}),
      ...this.buildVoidStatusWhere(query.voidStatus),
    };
  }

  /**
   * 卡片处置筛选条件（作用在关联卡关系上，不触碰订单自身字段）。
   *
   * - voided  = 含作废卡（部分或全部），用 some 关系筛选即可覆盖两种情况；
   * - partial = 既有作废卡、又有未作废卡，两个 some 条件取交集；
   * - all     = 有卡且全部作废：every + some(至少一张卡) 组合，
   *   单用 every 会让「0 张卡的未落账订单」被误判为全部作废；
   * - none    = 不含任何作废卡。
   */
  private buildVoidStatusWhere(
    voidStatus: MemberCardOrderVoidFilterValue | undefined,
  ): Prisma.MemberCardOrderWhereInput {
    if (!voidStatus) {
      return {};
    }
    if (voidStatus === 'voided') {
      return { cards: { some: { status: 'voided' } } };
    }
    if (voidStatus === 'partial') {
      return {
        AND: [
          { cards: { some: { status: 'voided' } } },
          { cards: { some: { status: { not: 'voided' } } } },
        ],
      };
    }
    if (voidStatus === 'all') {
      return {
        AND: [
          { cards: { some: {} } },
          { cards: { every: { status: 'voided' } } },
        ],
      };
    }
    return { cards: { none: { status: 'voided' } } };
  }

  /**
   * 批量统计本页订单的关联卡总数与作废卡数。
   *
   * 用一次 groupBy 按 (orderId, status) 聚合整页，避免逐单查询；
   * 空页直接跳过。
   *
   * 为什么不写成两个 groupBy、其中一个带 `status: 'voided'` 条件：
   * 那会让本接口在「服务已发布、迁移尚未执行」的窗口内直接 500——
   * PostgreSQL 会因枚举类型里没有 voided 而拒绝整个查询，
   * 连带把与作废无关的订单列表一起打挂。
   *
   * 改为按现有状态取值分组后在内存里汇总：数据库里没有 voided 时
   * 自然不会有该分组，voidedCardCount 为 0，列表照常可用；
   * 迁移执行之后同一个查询即可正确统计。这让本只读接口对枚举是否已迁移免疫，
   * 也顺带把两次查询合并成一次。
   */
  private async loadCardAggregates(
    orderIds: number[],
  ): Promise<Map<number, MemberCardOrderCardAggregate>> {
    const map = new Map<number, MemberCardOrderCardAggregate>();
    if (orderIds.length === 0) {
      return map;
    }

    const rows = await this.prisma.memberCard.groupBy({
      by: ['orderId', 'status'],
      where: { orderId: { in: orderIds } },
      _count: { _all: true },
    });

    for (const row of rows) {
      // 未关联售卡订单的卡（赠送 / 迁移）不参与订单聚合
      if (row.orderId === null) {
        continue;
      }

      const count = row._count._all;
      const current = map.get(row.orderId);
      if (!current) {
        map.set(row.orderId, {
          cardCount: count,
          voidedCardCount: row.status === 'voided' ? count : 0,
        });
        continue;
      }

      current.cardCount += count;
      if (row.status === 'voided') {
        current.voidedCardCount += count;
      }
    }

    return map;
  }
}
