import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { Money } from '../../shared/money.utils';
import type { TimeRange } from './dashboard-time.utils';

export interface SaleAggRow {
  totalRevenue: number;
  totalProfit: number;
  orderCount: number;
}

@Injectable()
export class DashboardAggregatorService {
  constructor(private readonly prisma: PrismaService) {}

  async aggregateSales(
    storeIds: number[],
    range: TimeRange,
  ): Promise<SaleAggRow> {
    const aggregation = await this.prisma.saleOrder.aggregate({
      where: {
        storeId: { in: storeIds },
        date: { gte: new Date(range.start), lte: new Date(range.end) },
      },
      _sum: {
        totalRevenue: true,
        totalProfit: true,
      },
      _count: {
        id: true,
      },
    });

    return {
      totalRevenue: Money.fromDbCents(
        aggregation._sum.totalRevenue ?? 0,
      ).toOutputYuan(),
      totalProfit: Money.fromDbCents(
        aggregation._sum.totalProfit ?? 0,
      ).toOutputYuan(),
      orderCount: aggregation._count.id,
    };
  }

  async aggregateCosts(storeIds: number[], range: TimeRange): Promise<number> {
    const aggregation = await this.prisma.costRecord.aggregate({
      where: {
        storeId: { in: storeIds },
        date: { gte: new Date(range.start), lte: new Date(range.end) },
      },
      _sum: {
        amount: true,
      },
    });

    return Money.fromDbCents(aggregation._sum.amount ?? 0).toOutputYuan();
  }

  /**
   * 合并 current / compare 两段区间的销售汇总为一条 raw SQL，
   * 用 `SUM(...) FILTER` 在一遍扫描中同时产出当前与环比的 revenue / profit / count。
   *
   * 原方案 `buildOverview` 调两次 `aggregateSales(storeIds, currentRange / compareRange)`，
   * 两次 Prisma aggregate 各自全条件扫描 `sale_orders`；合并后只扫一遍
   * `date BETWEEN compareStart AND currentEnd` 的行。
   */
  async aggregateSalesWithCompare(
    storeIds: number[],
    currentRange: TimeRange,
    compareRange: TimeRange,
  ): Promise<{ current: SaleAggRow; compare: SaleAggRow }> {
    const currentStart = new Date(currentRange.start);
    const currentEnd = new Date(currentRange.end);
    const compareStart = new Date(compareRange.start);
    const compareEnd = new Date(compareRange.end);

    const rows = await this.prisma.$queryRaw<
      Array<{
        current_revenue: bigint | null;
        current_profit: bigint | null;
        current_count: bigint | null;
        compare_revenue: bigint | null;
        compare_profit: bigint | null;
        compare_count: bigint | null;
      }>
    >`
      SELECT
        COALESCE(SUM(total_revenue) FILTER (
          WHERE date >= ${currentStart} AND date <= ${currentEnd}
        ), 0)::bigint AS current_revenue,
        COALESCE(SUM(total_profit) FILTER (
          WHERE date >= ${currentStart} AND date <= ${currentEnd}
        ), 0)::bigint AS current_profit,
        COUNT(*) FILTER (
          WHERE date >= ${currentStart} AND date <= ${currentEnd}
        )::bigint AS current_count,
        COALESCE(SUM(total_revenue) FILTER (
          WHERE date >= ${compareStart} AND date <= ${compareEnd}
        ), 0)::bigint AS compare_revenue,
        COALESCE(SUM(total_profit) FILTER (
          WHERE date >= ${compareStart} AND date <= ${compareEnd}
        ), 0)::bigint AS compare_profit,
        COUNT(*) FILTER (
          WHERE date >= ${compareStart} AND date <= ${compareEnd}
        )::bigint AS compare_count
      FROM sale_orders
      WHERE store_id IN (${Prisma.join(storeIds)})
        AND date >= ${compareStart}
        AND date <= ${currentEnd}
    `;

    const row = rows[0] ?? {
      current_revenue: BigInt(0),
      current_profit: BigInt(0),
      current_count: BigInt(0),
      compare_revenue: BigInt(0),
      compare_profit: BigInt(0),
      compare_count: BigInt(0),
    };

    return {
      current: {
        totalRevenue: Money.fromDbCents(
          Number(row.current_revenue ?? BigInt(0)),
        ).toOutputYuan(),
        totalProfit: Money.fromDbCents(
          Number(row.current_profit ?? BigInt(0)),
        ).toOutputYuan(),
        orderCount: Number(row.current_count ?? BigInt(0)),
      },
      compare: {
        totalRevenue: Money.fromDbCents(
          Number(row.compare_revenue ?? BigInt(0)),
        ).toOutputYuan(),
        totalProfit: Money.fromDbCents(
          Number(row.compare_profit ?? BigInt(0)),
        ).toOutputYuan(),
        orderCount: Number(row.compare_count ?? BigInt(0)),
      },
    };
  }

  /**
   * 合并 current / compare 两段区间的成本汇总为一条 raw SQL。
   *
   * 原方案调两次 `aggregateCosts`，合并后只扫一遍 `cost_records`。
   */
  async aggregateCostsWithCompare(
    storeIds: number[],
    currentRange: TimeRange,
    compareRange: TimeRange,
  ): Promise<{ current: number; compare: number }> {
    const currentStart = new Date(currentRange.start);
    const currentEnd = new Date(currentRange.end);
    const compareStart = new Date(compareRange.start);
    const compareEnd = new Date(compareRange.end);

    const rows = await this.prisma.$queryRaw<
      Array<{
        current_amount: bigint | null;
        compare_amount: bigint | null;
      }>
    >`
      SELECT
        COALESCE(SUM(amount) FILTER (
          WHERE date >= ${currentStart} AND date <= ${currentEnd}
        ), 0)::bigint AS current_amount,
        COALESCE(SUM(amount) FILTER (
          WHERE date >= ${compareStart} AND date <= ${compareEnd}
        ), 0)::bigint AS compare_amount
      FROM cost_records
      WHERE store_id IN (${Prisma.join(storeIds)})
        AND date >= ${compareStart}
        AND date <= ${currentEnd}
    `;

    const row = rows[0] ?? {
      current_amount: BigInt(0),
      compare_amount: BigInt(0),
    };

    return {
      current: Money.fromDbCents(
        Number(row.current_amount ?? BigInt(0)),
      ).toOutputYuan(),
      compare: Money.fromDbCents(
        Number(row.compare_amount ?? BigInt(0)),
      ).toOutputYuan(),
    };
  }

  async aggregateSalesByStore(
    storeIds: number[],
    range: TimeRange,
  ): Promise<Record<number, SaleAggRow>> {
    const rows = await this.prisma.saleOrder.groupBy({
      by: ['storeId'],
      where: {
        storeId: { in: storeIds },
        date: { gte: new Date(range.start), lte: new Date(range.end) },
      },
      _sum: {
        totalRevenue: true,
        totalProfit: true,
      },
      _count: {
        id: true,
      },
    });

    return rows.reduce<Record<number, SaleAggRow>>((result, row) => {
      result[row.storeId] = {
        totalRevenue: Money.fromDbCents(
          row._sum.totalRevenue ?? 0,
        ).toOutputYuan(),
        totalProfit: Money.fromDbCents(
          row._sum.totalProfit ?? 0,
        ).toOutputYuan(),
        orderCount: row._count.id,
      };
      return result;
    }, {});
  }

  async aggregateCostsByStore(
    storeIds: number[],
    range: TimeRange,
  ): Promise<Record<number, number>> {
    const rows = await this.prisma.costRecord.groupBy({
      by: ['storeId'],
      where: {
        storeId: { in: storeIds },
        date: { gte: new Date(range.start), lte: new Date(range.end) },
      },
      _sum: {
        amount: true,
      },
    });

    return rows.reduce<Record<number, number>>((result, row) => {
      result[row.storeId] = Money.fromDbCents(
        row._sum.amount ?? 0,
      ).toOutputYuan();
      return result;
    }, {});
  }
}
