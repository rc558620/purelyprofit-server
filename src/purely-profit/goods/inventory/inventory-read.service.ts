import { Injectable } from '@nestjs/common';
import type { ServerResponse } from 'node:http';
import { ConfigService } from '@nestjs/config';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import { CommerceAccessService } from '../../commerce/commerce-access.service';
import { PlatformMembershipAccessService } from '../../member/platform-membership/platform-membership-access.service';
import { PrismaService } from '../../../prisma/prisma.service';
import type {
  InventoryReportResponseDto,
  InventoryStatsResponseDto,
  PaginatedInventoryAdjustmentsResponseDto,
  PaginatedInventoryProductsResponseDto,
} from './dto/inventory.dto';
import {
  buildEmptyInventoryStatsResponse,
  buildInventoryStats,
  buildInventoryStatsFromAggregate,
  matchesInventoryFilters,
  resolveInventoryAlertLevel,
  sortInventoryProducts,
} from './inventory.domain';
import {
  buildEmptyInventoryReportResponse,
  buildInventoryProductResponse,
  buildInventoryReportResponse,
  buildPaginatedInventoryAdjustmentsResponse,
  buildPaginatedInventoryProductsResponse,
} from './inventory.mapper';
import { queryInventoryProductPage } from './inventory-product-page.query';
import { queryInventoryProductsByNamePage } from './inventory-products-name-page';
import {
  encodeInventoryAdjustmentCursor,
  resolveInventoryAdjustmentPaging,
} from './inventory-adjustments.cursor';
import {
  encodeInventoryProductCursor,
  resolveInventoryProductPaging,
} from './inventory-products.cursor';
import type { InventoryProductPaging } from './inventory-products.cursor';
import {
  queryInventoryAdjustmentPage,
  queryInventoryProducts,
  queryInventoryReportRows,
  queryInventoryStatsAggregate,
} from './inventory.query';
import type {
  InventoryAdjustmentsListQueryInput,
  InventoryProductListQueryInput,
  InventoryReportQueryInput,
  InventoryReportRow,
} from './inventory.types';
import { safeStreamCsvExport } from '../../../shared/stream-export.utils';

/**
 * CSV 行惰性产出：导出时不再先 map 出一份完整的行数组，
 * 让 safeStreamCsvExport 边迭代边写入，峰值内存少一份 O(n) 的中间数组。
 */
function* buildInventoryReportCsvRows(
  rows: Iterable<InventoryReportRow>,
): Generator<unknown[], void, unknown> {
  for (const row of rows) {
    yield [
      row.name,
      row.category,
      row.stock,
      row.alertThreshold,
      resolveInventoryAlertLevel(row.stock, row.alertThreshold),
    ];
  }
}

@Injectable()
export class InventoryReadService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    private readonly commerceAccessService: CommerceAccessService,
    private readonly platformMembershipAccessService: PlatformMembershipAccessService,
  ) {}

  async listProducts(
    user: AuthenticatedUser,
    query: InventoryProductListQueryInput,
  ): Promise<PaginatedInventoryProductsResponseDto> {
    const storeId = await this.commerceAccessService.resolveViewStoreId(
      user,
      query.storeId,
      'inventory:view',
      '无权查看该门店库存商品',
    );
    // 入参校验先于取数：cursor 非法（或与 sortBy 不匹配）时直接 400，不白跑一次查询
    const paging = resolveInventoryProductPaging(
      query,
      this.resolvePagingBounds(),
    );

    if (storeId === null) {
      /*
       * 无权限时仍检查分页参数，确保返回结构的 page/pageSize 与调用方预期一致。
       * 不传分页参数时返回空全量结构（page=1, pageSize=0）。
       * 先解码游标（上面已执行），非法游标同样按 400 拒绝。
       */
      if (
        query.page !== undefined ||
        query.pageSize !== undefined ||
        paging.cursor !== null
      ) {
        return buildPaginatedInventoryProductsResponse({
          items: [],
          total: 0,
          page: paging.page,
          pageSize: paging.limit,
          hasMore: false,
          nextCursor: null,
        });
      }
      return buildPaginatedInventoryProductsResponse({
        items: [],
        total: 0,
        page: 1,
        pageSize: 0,
        hasMore: false,
        nextCursor: null,
      });
    }

    /* D3 修复：不传分页参数时返回全量（保持向后兼容）。 */
    const hasPagination =
      query.page !== undefined ||
      query.pageSize !== undefined ||
      paging.cursor !== null;

    if (hasPagination) {
      return this.listProductsByStoreId({ storeId, query, paging });
    }

    return this.listAllProductsByStoreId(storeId, query);
  }

  /**
   * 报表数据的统一入口校验：门店可见性 + 导出配额。
   *
   * JSON 报表与 CSV 导出共用，避免两条链路各自维护一份权限判断而漂移——
   * 尤其不能让 CSV 绕过 ensureReportExportEnabled（D1 修复过的越权导出）。
   */
  private async resolveReportStoreId(
    user: AuthenticatedUser,
    query: InventoryReportQueryInput,
  ): Promise<number | null> {
    const storeId = await this.commerceAccessService.resolveViewStoreId(
      user,
      query.storeId,
      'inventory:view',
      '无权查看该门店库存报表',
    );

    if (storeId === null) {
      return null;
    }

    const callerIsSubAccount =
      user.currentMembership?.subjectType === 'sub_account';
    if (query.export) {
      await this.platformMembershipAccessService.ensureReportExportEnabled(
        storeId,
        callerIsSubAccount,
      );
    }

    return storeId;
  }

  async getReport(
    user: AuthenticatedUser,
    query: InventoryReportQueryInput,
  ): Promise<InventoryReportResponseDto> {
    const storeId = await this.resolveReportStoreId(user, query);

    if (storeId === null) {
      return buildEmptyInventoryReportResponse();
    }

    /*
     * BUG-2 修复：统计基于筛选后的商品列表计算，保证概况与明细口径一致。
     * BUG-6 修复：不再使用 Number.MAX_SAFE_INTEGER 全量加载，直接复用筛选结果。
     */
    const result = await queryInventoryProducts(this.prisma, storeId, query);
    const filtered = result.items.filter((p) =>
      matchesInventoryFilters(p, query),
    );
    const sorted = sortInventoryProducts(filtered, query.sortBy);
    const summary = buildInventoryStats(sorted);
    const products = sorted.map(buildInventoryProductResponse);

    return buildInventoryReportResponse(summary, products);
  }

  /**
   * 流式导出库存报表 CSV。
   *
   * 不走 getReport：报表接口要返回明细（含价格、图片、时间戳），而 CSV 只用 5 列，
   * 这里改查只含报表列的轻量行，省掉整行传输与内存占用；
   * 筛选与排序复用同一套 domain 口径，保证与 JSON 报表内容一致。
   */
  async streamReportCsv(
    reply: ServerResponse,
    user: AuthenticatedUser,
    query: InventoryReportQueryInput,
  ): Promise<void> {
    const storeId = await this.resolveReportStoreId(user, query);

    const rows =
      storeId === null
        ? []
        : await queryInventoryReportRows(this.prisma, storeId, query);

    const sorted = sortInventoryProducts(
      rows.filter((row) => matchesInventoryFilters(row, query)),
      query.sortBy,
    );

    safeStreamCsvExport(
      reply,
      'inventory-report.csv',
      ['商品名称', '分类', '当前库存', '预警阈值', '库存状态'],
      buildInventoryReportCsvRows(sorted),
    );
  }

  async listAdjustments(
    user: AuthenticatedUser,
    query: InventoryAdjustmentsListQueryInput,
  ): Promise<PaginatedInventoryAdjustmentsResponseDto> {
    const storeId = await this.commerceAccessService.resolveViewStoreId(
      user,
      query.storeId,
      'inventory:view',
      '无权查看该门店库存记录',
    );
    // 入参校验先于取数：cursor 非法时直接 400，不白跑一次查询
    const paging = resolveInventoryAdjustmentPaging(
      query,
      this.resolvePagingBounds(),
    );

    if (storeId === null) {
      return buildPaginatedInventoryAdjustmentsResponse({
        items: [],
        total: 0,
        page: paging.page,
        pageSize: paging.limit,
        hasMore: false,
        nextCursor: null,
      });
    }

    const { items, total } = await queryInventoryAdjustmentPage(this.prisma, {
      storeId,
      query,
      skip: paging.offset,
      // 游标路径多取一行做「是否还有下一页」探测，省掉一次额外查询
      take: paging.cursor ? paging.limit + 1 : paging.limit,
      cursor: paging.cursor,
    });

    const hasMore = paging.cursor
      ? items.length > paging.limit
      : paging.offset + items.length < total;
    const pageItems = paging.cursor ? items.slice(0, paging.limit) : items;
    const lastItem = pageItems.at(-1);

    return buildPaginatedInventoryAdjustmentsResponse({
      items: pageItems,
      total,
      page: paging.page,
      pageSize: paging.limit,
      hasMore,
      nextCursor:
        hasMore && lastItem ? encodeInventoryAdjustmentCursor(lastItem) : null,
    });
  }

  async getStats(
    user: AuthenticatedUser,
    storeId?: number,
  ): Promise<InventoryStatsResponseDto> {
    const resolvedStoreId = await this.commerceAccessService.resolveViewStoreId(
      user,
      storeId,
      'inventory:view',
      '无权查看该门店库存数据',
    );

    if (resolvedStoreId === null) {
      return buildEmptyInventoryStatsResponse();
    }

    /* 概况只统计不返回明细：交给库内一次聚合，避免把全店 SKU 拉回内存 */
    const aggregate = await queryInventoryStatsAggregate(
      this.prisma,
      resolvedStoreId,
    );
    return buildInventoryStatsFromAggregate(aggregate);
  }

  /**
   * 已通过门店权限校验后的分页查询。
   *
   * 默认路径走一次 raw SQL：筛选 / 排序 / COUNT / LIMIT 全部下推 DB，
   * 只回传当前页，消除原先「预警分支全量拉回 + 内存 sort + slice」和
   * 「普通分支无 orderBy 导致跨页重复 / 遗漏」两个问题。
   *
   * sortBy=name 例外：domain 用 localeCompare('zh-CN') 做中文拼音排序，
   * PG 默认 collation 是码点序，下推会改变用户可见顺序；这条低频路径
   * 暂留内存排序，待确认排序口径后再统一。
   */
  private async listProductsByStoreId(params: {
    storeId: number;
    query: InventoryProductListQueryInput;
    paging: InventoryProductPaging;
  }): Promise<PaginatedInventoryProductsResponseDto> {
    const { storeId, query, paging } = params;
    const { page, limit, offset, cursor } = paging;
    // 游标路径多取一行做「是否还有下一页」探测，省掉一次额外查询
    const take = cursor ? limit + 1 : limit;
    const result =
      query.sortBy === 'name'
        ? await queryInventoryProductsByNamePage(this.prisma, storeId, query, {
            skip: offset,
            take,
            cursor,
          })
        : await queryInventoryProductPage(this.prisma, {
            storeId,
            query,
            skip: offset,
            take,
            cursor,
          });

    /*
     * 到底判定：游标路径看探测行（limit + 1）是否存在；offset 路径只能由 total 推导。
     * 两条路径都产出 nextCursor，前端可逐步从 page 切到游标。
     */
    const hasMore = cursor
      ? result.items.length > limit
      : offset + result.items.length < result.total;
    const pageItems = cursor ? result.items.slice(0, limit) : result.items;
    const lastItem = pageItems.at(-1);

    return buildPaginatedInventoryProductsResponse({
      items: pageItems,
      total: result.total,
      page,
      pageSize: limit,
      hasMore,
      nextCursor:
        hasMore && lastItem
          ? encodeInventoryProductCursor(lastItem, query.sortBy ?? 'alert')
          : null,
    });
  }

  /**
   * D3 修复：不传分页参数时返回全量结果（保持向后兼容）。
   * 避免 resolvePagination 默认截断为 defaultPageSize 条。
   */
  private async listAllProductsByStoreId(
    storeId: number,
    query: InventoryProductListQueryInput,
  ): Promise<PaginatedInventoryProductsResponseDto> {
    const result = await queryInventoryProducts(this.prisma, storeId, query);

    const filteredAndSorted = sortInventoryProducts(
      result.items.filter((product) => matchesInventoryFilters(product, query)),
      query.sortBy,
    );

    return buildPaginatedInventoryProductsResponse({
      items: filteredAndSorted,
      total: filteredAndSorted.length,
      page: 1,
      pageSize: filteredAndSorted.length,
      hasMore: false,
      nextCursor: null,
    });
  }

  private resolvePagingBounds(): {
    defaultPageSize: number;
    maxPageSize: number;
  } {
    return {
      defaultPageSize:
        this.configService.get<number>('app.defaultPageSize') ?? 20,
      maxPageSize: this.configService.get<number>('app.maxPageSize') ?? 100,
    };
  }
}
