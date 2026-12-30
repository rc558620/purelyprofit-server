// 商家端自助订单只读列表：仅查询已支付已入账订单，进度按 settledAt（已入账/已结账）筛选
import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { CommerceAccessService } from '../../commerce/commerce-access.service';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import { SELF_ORDER_LIST_SELECT } from '../../../purely-club/self-ordering/club-self-ordering-order.mapper';
import { loadSelfOrderSpaceLabels } from '../../../purely-club/self-ordering/self-order-space-label.helper';
import {
  buildProfitSelfOrderWhere,
  toProfitSelfOrderItem,
} from './self-ordering-manage.helper';
import type {
  ProfitSelfOrderListResponseDto,
  QueryProfitSelfOrdersDto,
} from './dto/self-ordering-manage.dto';

@Injectable()
export class ProfitSelfOrderingManageService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly commerceAccessService: CommerceAccessService,
  ) {}

  /** 当前门店已入账自助订单分页列表（权限由 self-ordering:view 控制） */
  async listOrders(
    user: AuthenticatedUser,
    query: QueryProfitSelfOrdersDto,
  ): Promise<ProfitSelfOrderListResponseDto> {
    const storeId =
      this.commerceAccessService.resolveSingleStoreIdWithAllPermissions(
        user,
        ['self-ordering:view'],
        '无权查看该门店自助订单',
        'general',
      );
    const where = buildProfitSelfOrderWhere(storeId, query);
    const limit = query.limit ?? 20;
    const offset = query.offset ?? 0;
    const [total, rows] = await Promise.all([
      this.prisma.selfOrder.count({ where }),
      this.prisma.selfOrder.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit,
        skip: offset,
        select: SELF_ORDER_LIST_SELECT,
      }),
    ]);
    const labels = await loadSelfOrderSpaceLabels(
      this.prisma,
      rows.map((row) => row.spaceId),
    );
    return {
      items: rows.map((row) =>
        toProfitSelfOrderItem(row, labels.get(row.spaceId) ?? ''),
      ),
      total,
      nextCursor: null,
      hasMore: offset + rows.length < total,
    };
  }
}
