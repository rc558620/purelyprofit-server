import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { open, rm, type FileHandle } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import { CommerceAccessService } from '../../commerce/commerce-access.service';

import { PlatformMembershipAccessService } from '../../member/platform-membership/platform-membership-access.service';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  buildCacheRefreshTaskKey,
  buildSalesReportCacheKey,
} from '../../../redis/keys';
import { RefreshableCacheService } from '../../../redis/refreshable-cache.service';
import { writeCsvChunk } from '../../../shared/stream-export.utils';
import type {
  SalesReportQueryDto,
  SalesReportResponseDto,
} from './dto/sales-record.dto';
import {
  buildScanOrderingEnrichment,
  buildSpaceSessionSpecsEnrichment,
} from './sales-record-enrichment';
import { createSalesReportRowsAccumulator } from './sales-record-report-aggregation';
import {
  openTempCsvForRead,
  readTempCsvText,
  writeTempCsvChunk,
} from './sales-record-report-temp-file';
import {
  buildCsvRowFromOrder,
  createSalesReportCsvSummaryBuilder,
  resolvePeriodLabel,
  serializeSalesReportCsvRows,
  startSalesReportCsv,
  streamSalesReportCsv,
  type SalesReportSpecsRowsMap,
} from './sales-record-report-csv';
import {
  resolveSalesRecordAmountsFromOrder,
  resolveSalesRecordAmountsWithRowsFromOrder,
} from './sales-record.domain';
import {
  queryScanOrderingDetails,
  querySpaceSessionSpecDetails,
} from './sales-record.query';
import {
  querySaleOrdersForCsv,
  type SalesCsvOrder,
} from './sales-record-export.query';
import { queryReportOrders } from './sales-record-report.query';
import {
  buildEmptySalesReport,
  buildSalesCurrentRange,
} from './sales-record-read.utils';

const SALES_REPORT_CACHE_TTL_SECONDS = 60;
const SALES_REPORT_REFRESH_AFTER_MS = 15_000;

/** CSV 导出 keyset 游标分批大小：平衡数据库往返次数与单批常驻内存（500 单/批） */
const SALES_REPORT_CSV_BATCH_SIZE = 500;

@Injectable()
export class SalesRecordReportService {
  private readonly logger = new Logger(SalesRecordReportService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly refreshableCache: RefreshableCacheService,
    private readonly commerceAccessService: CommerceAccessService,
    private readonly platformMembershipAccessService: PlatformMembershipAccessService,
  ) {}

  async getReport(
    user: AuthenticatedUser,
    query: SalesReportQueryDto,
  ): Promise<SalesReportResponseDto> {
    const storeId = await this.commerceAccessService.resolveViewStoreId(
      user,
      query.storeId,
      'report:view',
      '无权查看该门店销售报表',
    );

    if (storeId === null) {
      return buildEmptySalesReport();
    }

    const callerIsSubAccount =
      user.currentMembership?.subjectType === 'sub_account';
    if (query.export) {
      await this.platformMembershipAccessService.ensureReportExportEnabled(
        storeId,
        callerIsSubAccount,
      );
    }

    const cacheKey = buildSalesReportCacheKey(storeId, {
      scope: callerIsSubAccount ? 'sub_account' : 'owner',
      period: query.period,
      year: query.year,
      customDate:
        query.customDate !== undefined ? String(query.customDate) : undefined,
      rangeStartDate:
        query.rangeStartDate !== undefined
          ? String(query.rangeStartDate)
          : undefined,
      rangeEndDate:
        query.rangeEndDate !== undefined
          ? String(query.rangeEndDate)
          : undefined,
    });

    return this.refreshableCache.getOrLoadRefreshableJson({
      cacheKey,
      taskKey: buildCacheRefreshTaskKey(cacheKey),
      ttlSeconds: SALES_REPORT_CACHE_TTL_SECONDS,
      refreshAfterMs: SALES_REPORT_REFRESH_AFTER_MS,
      loadValue: () => this.buildReport(storeId, callerIsSubAccount, query),
      refreshValue: () => this.buildReport(storeId, callerIsSubAccount, query),
    });
  }

  private async buildReport(
    storeId: number,
    callerIsSubAccount: boolean,
    query: SalesReportQueryDto,
  ): Promise<SalesReportResponseDto> {
    const range = await this.platformMembershipAccessService.clampHistoryRange(
      storeId,
      buildSalesCurrentRange(query),
      callerIsSubAccount,
    );
    if (range.empty) {
      return buildEmptySalesReport();
    }

    // 报表只做金额与按天商品聚合，走精简字段查询（where / orderBy / 金额口径与列表一致）
    const orders = await queryReportOrders(this.prisma, {
      storeId,
      range: { start: range.start, end: range.end },
    });

    // 单趟遍历：每笔有效订单只构造一次可见行与金额，汇总与按天商品聚合复用同一份结果
    const summaryBuilder = createSalesReportCsvSummaryBuilder();
    const rowsAccumulator = createSalesReportRowsAccumulator();
    let totalQuantity = 0;
    for (const order of orders) {
      if (order.refund) continue;
      const { amounts, visibleRows } =
        resolveSalesRecordAmountsWithRowsFromOrder(order);
      summaryBuilder.addOrderAmounts(amounts);
      totalQuantity += amounts.totalQuantity;
      rowsAccumulator.addOrder(order, amounts, visibleRows);
    }
    // 汇总与 CSV 共用同一份累加逻辑，避免报表页与导出文件出现「同周期两个客单价」
    const totals = summaryBuilder.build();
    // 商品明细沿用同一份可见行 / 订单级金额，保证明细营业额合计 = 汇总营业额
    const dailySales = rowsAccumulator.build();

    return {
      summary: {
        totalQuantity,
        totalRevenue: totals.totalRevenue,
        orderCount: totals.orderCount,
        avgOrderValue: totals.avgOrderValue,
      },
      dailySales,
    };
  }

  /** 流式导出销售记录 CSV（O(批量) 内存）；汇总与明细来自同一次扫描 */
  async streamReportCsv(
    reply: ServerResponse,
    user: AuthenticatedUser,
    query: SalesReportQueryDto,
  ): Promise<void> {
    const storeId = await this.commerceAccessService.resolveViewStoreId(
      user,
      query.storeId,
      'report:view',
      '无权查看该门店销售报表',
    );

    if (storeId === null) {
      streamSalesReportCsv(reply, [], query);
      return;
    }

    const callerIsSubAccount =
      user.currentMembership?.subjectType === 'sub_account';
    await this.platformMembershipAccessService.ensureReportExportEnabled(
      storeId,
      callerIsSubAccount,
    );

    const range = await this.platformMembershipAccessService.clampHistoryRange(
      storeId,
      buildSalesCurrentRange(query),
      callerIsSubAccount,
    );
    if (range.empty) {
      streamSalesReportCsv(reply, [], query);
      return;
    }

    // 单趟 keyset 扫描：金额写入临时文件，扫描完再写汇总头并回读（同一份快照）
    const isReplyClosed = (): boolean =>
      reply.destroyed === true || reply.writableEnded === true;
    const tempFilePath = join(
      tmpdir(),
      `purelyprofit-sales-report-${randomUUID()}.csv`,
    );
    let tempFileHandle: FileHandle | null = null;
    let readHandle: FileHandle | null = null;
    let headersStarted = false;
    let responseCompleted = false;

    try {
      tempFileHandle = await open(tempFilePath, 'w');
      const summaryBuilder = createSalesReportCsvSummaryBuilder();
      let after: { date: Date; id: number } | undefined;
      let writtenBytes = 0;

      for (;;) {
        if (isReplyClosed()) return;
        const orders = await querySaleOrdersForCsv(this.prisma, {
          storeId,
          range: { start: range.start, end: range.end },
          after,
          take: SALES_REPORT_CSV_BATCH_SIZE,
        });
        if (orders.length === 0) break;
        if (isReplyClosed()) return;

        const specsRowsMap = await this.resolveSpecsRowsMap(orders);
        if (isReplyClosed()) return;

        const batchRows: string[][] = [];
        for (const order of orders) {
          const amounts = resolveSalesRecordAmountsFromOrder(order);
          // 汇总与明细共用同一份金额结果：同批订单金额只算一次
          if (!order.refund) {
            summaryBuilder.addOrderAmounts(amounts);
          }
          batchRows.push(
            buildCsvRowFromOrder(order, specsRowsMap.get(order.id), amounts),
          );
        }
        writtenBytes += await writeTempCsvChunk(
          tempFileHandle,
          serializeSalesReportCsvRows(batchRows),
        );

        if (orders.length < SALES_REPORT_CSV_BATCH_SIZE) break;
        const lastOrder = orders[orders.length - 1];
        after = { date: lastOrder.date, id: lastOrder.id };
      }

      await tempFileHandle.close();
      tempFileHandle = null;
      if (isReplyClosed()) return;

      // 写响应头前校验临时文件完整性；此阶段失败由全局过滤器返回 JSON 错误
      readHandle = await this.openTempCsvReadHandle(tempFilePath);
      const tempStat = await readHandle.stat();
      if (tempStat.size !== writtenBytes) {
        throw new Error('销售记录 CSV 临时文件校验失败');
      }

      const periodLabel = resolvePeriodLabel(query);
      startSalesReportCsv(reply, summaryBuilder.build(), periodLabel);
      headersStarted = true;

      const readBytes = await readTempCsvText(
        readHandle,
        async (text) => writeCsvChunk(reply, text),
        isReplyClosed,
      );
      if (isReplyClosed()) return;
      if (readBytes !== writtenBytes) {
        throw new Error('销售记录 CSV 临时文件读取不完整');
      }
      responseCompleted = true;
    } catch (error) {
      // 响应头已发出后发生读盘/校验失败：中断连接而非正常 end，客户端不会误判为完整下载
      if (headersStarted) {
        this.logger.error(
          '销售记录 CSV 导出回读临时文件失败，已中断响应',
          error instanceof Error ? error.stack : String(error),
        );
        return;
      }
      throw error;
    } finally {
      if (tempFileHandle) {
        try {
          await tempFileHandle.close();
        } catch {
          // 句柄已关闭/异常时忽略，继续清理临时文件
        }
      }
      if (readHandle) {
        try {
          await readHandle.close();
        } catch {
          // 读取句柄可能因连接中断提前关闭，忽略
        }
      }
      try {
        await rm(tempFilePath, { force: true });
      } catch {
        // 临时文件清理失败不影响本次响应，交由系统临时目录回收
      }
      if (headersStarted && reply.destroyed !== true) {
        if (responseCompleted) {
          if (reply.writableEnded !== true) {
            reply.end();
          }
        } else if (
          reply.writableEnded !== true &&
          typeof reply.destroy === 'function'
        ) {
          reply.destroy();
        }
      }
    }
  }

  /** 打开临时 CSV 读取句柄（独立方法便于单测注入读盘异常） */
  private openTempCsvReadHandle(filePath: string): Promise<FileHandle> {
    return openTempCsvForRead(filePath);
  }

  /**
   * 批量解析订单规格行（订单 id → 与 `order.items` 原始索引对齐的规格名列表）。
   *
   * 与销售记录列表接口同口径，两种来源分别回源：
   * - 扫码点餐订单：`scanOrder.items.specs`（按数量展开）
   * - 空间会话结账订单（自助下单 / 追加点单）：`spaceSession.sessionItems.specNames`（行级）
   *
   * 未命中（无规格 / 数据缺失）时不写入 map，调用方按「无规格」渲染。
   */
  private async resolveSpecsRowsMap(
    orders: SalesCsvOrder[],
  ): Promise<SalesReportSpecsRowsMap> {
    const specsRowsMap: SalesReportSpecsRowsMap = new Map();
    if (orders.length === 0) return specsRowsMap;

    const scanOrderIds = orders
      .map((order) => order.scanOrderId)
      .filter((id): id is number => id !== null && id !== undefined);
    // 与列表接口同口径：已加载的 spaceSession 为空时不可能命中会话规格行，
    // 收窄 IN 集合可避免每批导出都把整批普通订单 ID 带进 space_sessions 查询。
    const nonScanSaleOrderIds = orders
      .filter(
        (order) => order.scanOrderId === null && order.spaceSession !== null,
      )
      .map((order) => order.id);

    const [scanDetails, spaceSessionSpecs] = await Promise.all([
      queryScanOrderingDetails(this.prisma, scanOrderIds),
      querySpaceSessionSpecDetails(this.prisma, nonScanSaleOrderIds),
    ]);
    const scanDetailMap = new Map(
      scanDetails.map((detail) => [detail.id, detail]),
    );
    // key 必须是 SaleOrder.id（会话侧外键），不能用 spaceSession.id
    const spaceSessionMap = new Map(
      spaceSessionSpecs
        .filter((session) => session.saleOrderId !== null)
        .map((session) => [session.saleOrderId as number, session]),
    );

    for (const order of orders) {
      if (order.scanOrderId !== null) {
        const detail = scanDetailMap.get(order.scanOrderId);
        if (detail) {
          specsRowsMap.set(
            order.id,
            buildScanOrderingEnrichment(order, detail).specsRows,
          );
        }
        continue;
      }
      const session = spaceSessionMap.get(order.id);
      if (session) {
        specsRowsMap.set(
          order.id,
          buildSpaceSessionSpecsEnrichment(order, session).specsRows,
        );
      }
    }

    return specsRowsMap;
  }
}
