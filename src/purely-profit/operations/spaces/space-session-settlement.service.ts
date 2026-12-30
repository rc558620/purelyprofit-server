import { ConflictException, Injectable, Logger } from '@nestjs/common';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import { PrismaService, TX_TIMEOUT_LONG } from '../../../prisma/prisma.service';
import { CacheInvalidatorService } from '../../../redis/invalidator';
import { RedisService } from '../../../redis/redis.service';
import { buildSpaceLivePreviewBroadcastSnapshotKey } from '../../../redis/cache-keys';
import {
  acquireSettlementLock,
  releaseSettlementLock,
  type SpaceSessionSettlementLock,
} from './space-session-settlement-lock.shared';
import { runSettlementTransaction } from './space-session-settlement-persist.shared';
import { preloadSettlementSaleOrderData } from './space-session-settlement-preload.shared';
import { SpaceReservationsStateService } from './space-reservations-state.service';
import { SpaceSessionSaleOrderService } from './space-session-sale-order.service';
import { SpaceCareRecordWriterService } from './space-care-record-writer.service';
import {
  buildCareRecordSnapshot,
  resolveVoucherProductName,
} from './space-care-record-snapshot.shared';
import { MarketingConsumptionLinkService } from '../../marketing/marketing-consumption-link.service';
import { CommissionCoreService } from '../commission/commission-core.service';
import { ScanOrderingRealtimeService } from '../../../purely-club/scan-ordering/scan-ordering-realtime.service';
import {
  buildSelfOrderStatusRealtimePayload,
  SELF_ORDER_STATUS_REALTIME_SELECT,
} from '../../../purely-club/self-ordering/self-order-realtime.shared';
import type {
  SettleSpaceSessionParams,
  SettleSpaceSessionResult,
} from './space-session-settlement.types';

@Injectable()
export class SpaceSessionSettlementService {
  private readonly logger = new Logger(SpaceSessionSettlementService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly saleOrderService: SpaceSessionSaleOrderService,
    private readonly cacheInvalidatorService: CacheInvalidatorService,
    private readonly redisService: RedisService,
    private readonly reservationsStateService: SpaceReservationsStateService,
    private readonly marketingConsumptionLinkService: MarketingConsumptionLinkService,
    private readonly commissionCoreService: CommissionCoreService,
    private readonly careRecordWriterService: SpaceCareRecordWriterService,
    private readonly realtimeService: ScanOrderingRealtimeService,
  ) {}

  async settleSession(
    user: AuthenticatedUser,
    params: SettleSpaceSessionParams,
  ): Promise<SettleSpaceSessionResult> {
    const lock = await acquireSettlementLock(
      this.redisService,
      params.session.id,
    );
    if (!lock) {
      throw new ConflictException('当前会话正在结账中，请稍后重试');
    }

    try {
      // 建单目录与操作员快照原本就在非事务 this.prisma 上读取（无库存扣减/价格覆盖），
      // 提前到主事务外并行拉取，避免持空间行锁期间再借池连接查目录/员工。
      const preloadedSaleOrder = await preloadSettlementSaleOrderData(
        this.prisma,
        user,
        params,
      );
      const updated = await this.prisma.$transaction(
        (transaction) =>
          runSettlementTransaction(transaction, {
            user,
            params,
            preloadedSaleOrder,
            services: {
              saleOrderService: this.saleOrderService,
              reservationsStateService: this.reservationsStateService,
              marketingConsumptionLinkService:
                this.marketingConsumptionLinkService,
              commissionCoreService: this.commissionCoreService,
            },
          }),
        { timeout: TX_TIMEOUT_LONG },
      );

      await this.invalidateSettlementCaches(params);
      await this.publishSettlementSettled(params, updated);
      await this.publishSelfOrderSettledStatuses(params);
      await this.writeSettlementCareRecord(user, params, updated);

      return updated;
    } finally {
      await this.releaseSettlementLockSafely(params.session.id, lock);
    }
  }

  /**
   * 结账主事务已提交：缓存失效失败只降级为告警，禁止把成功结账打成 500。
   * 最坏结果是看板/销售额短时陈旧，由缓存 TTL 与下一次写操作兜底。
   */
  private async invalidateSettlementCaches(
    params: SettleSpaceSessionParams,
  ): Promise<void> {
    // 三条失效链路互不依赖，并行执行省去两次串行往返
    // （与 marketing-consumption-link 内部的并行口径保持一致）。
    try {
      await Promise.all([
        this.cacheInvalidatorService.invalidateSalesDerived(
          params.session.storeId,
        ),
        // 空间看板/列表缓存失效：结账会同时改变空间运行态与今日营业额
        this.cacheInvalidatorService.invalidateSpacesReadCaches(
          params.session.storeId,
        ),
        // F9: 空间结算可能新增/更新了营销会员，失效营销中心衍生缓存
        this.marketingConsumptionLinkService.invalidateMarketingDerived(
          params.session.storeId,
        ),
      ]);
    } catch (error: unknown) {
      this.logger.warn(
        `[space-settlement] 结账后缓存失效失败 sessionId=${params.session.id} storeId=${params.session.storeId} reason=${error instanceof Error ? error.name : 'UnknownError'}`,
      );
    }
  }

  /**
   * 结账完成实时广播：商家端空间管理页据此立即回源刷新房态。
   * 自动结账由后台定时任务触发，没有 HTTP 响应可以承载结果，
   * 缺了这条广播页面只能等下一次轮询或手动刷新才能看到已结账。
   * 广播内部已吞掉 Redis 异常，失败只影响实时性，不影响已提交的结账结果。
   */
  private async publishSettlementSettled(
    params: SettleSpaceSessionParams,
    updated: SettleSpaceSessionResult,
  ): Promise<void> {
    this.realtimeService.publishSpaceSessionSettled({
      storeId: params.session.storeId,
      sessionId: params.session.id,
      spaceId: params.session.spaceId,
      spaceName: updated.session.space?.name ?? '',
      totalAmount: params.settlement.totalAmount,
      source: params.source ?? 'manual',
      settledAt: new Date(params.checkoutAt).toISOString(),
    });
    // 结账后清理该会话的上次广播签名，避免已结账会话的签名键滞留到 TTL
    try {
      await this.redisService.del(
        buildSpaceLivePreviewBroadcastSnapshotKey(params.session.id),
      );
    } catch (error: unknown) {
      this.logger.debug(
        `[space-settlement] 清理实时预览签名失败 sessionId=${params.session.id} reason=${
          error instanceof Error ? error.name : 'UnknownError'
        }`,
      );
    }
  }

  /** 结账提交后广播本单已入账单自助订单的「已结账」状态（失败只告警，不影响已提交结账） */
  private async publishSelfOrderSettledStatuses(
    params: SettleSpaceSessionParams,
  ): Promise<void> {
    try {
      const settledOrders = await this.prisma.selfOrder.findMany({
        where: {
          sessionId: params.session.id,
          paymentStatus: 'paid',
          settledAt: { not: null },
          deletedAt: null,
        },
        select: SELF_ORDER_STATUS_REALTIME_SELECT,
      });
      for (const order of settledOrders) {
        this.realtimeService.publishSelfOrderStatusChanged(
          buildSelfOrderStatusRealtimePayload(order),
        );
      }
    } catch (error: unknown) {
      this.logger.warn(
        `[space-settlement] 推送自助订单已结账状态失败 sessionId=${params.session.id} reason=${
          error instanceof Error ? error.name : 'UnknownError'
        }`,
      );
    }
  }

  /**
   * 会员护理档案建档：刻意放在结账主事务提交之后、独立短事务内。
   *
   * PostgreSQL 中事务内任一语句失败会中止整个事务，此后 catch 也救不回来
   * （后续语句与 COMMIT 必然失败）——「事务内 try/catch 保证建档失败不
   * 回滚结账」在 PG 上做不到。独立事务 + sessionId 幂等 + 失败 error 日志
   * 告警，是同时满足可观测与结账不被拖垮的唯一可行结构；
   * 代价是存在「结账成功但建档失败」的窗口，需按 sessionId 幂等重放补偿。
   *
   * purelyClub 团购券开台的会话：反查券对应商品名作为护理项目展示名，
   * 避免「台位费 X分钟」计费行污染护理档案。反查是纯展示增强，失败时退化
   * 为 null（建档侧会走「场地结账」兜底），绝不允许把已提交的结账打成接口失败。
   */
  private async writeSettlementCareRecord(
    user: AuthenticatedUser,
    params: SettleSpaceSessionParams,
    updated: SettleSpaceSessionResult,
  ): Promise<void> {
    let voucherProductName: string | null = null;
    try {
      voucherProductName = await resolveVoucherProductName(
        this.prisma,
        params.session.storeId,
        updated.session.prepaidVoucherCode,
      );
    } catch (error: unknown) {
      this.logger.warn(
        `[space-settlement] 反查团购券商品名失败 sessionId=${params.session.id} storeId=${params.session.storeId} reason=${error instanceof Error ? error.name : 'UnknownError'}`,
      );
    }
    await this.careRecordWriterService.writeAfterSettlement({
      storeId: params.session.storeId,
      sessionId: params.session.id,
      guestPhone: params.session.guestPhone,
      visitAt: params.checkoutAt,
      requestId: params.requestId,
      staffId: user.currentMembership?.staffId ?? null,
      ...buildCareRecordSnapshot(updated, voucherProductName),
    });
  }

  private async releaseSettlementLockSafely(
    sessionId: number,
    lock: SpaceSessionSettlementLock,
  ): Promise<void> {
    try {
      await releaseSettlementLock(this.redisService, lock);
    } catch (error: unknown) {
      this.logger.warn(
        `releaseSettlementLock failed sessionId=${sessionId} reason=${error instanceof Error ? error.name : 'UnknownError'}`,
      );
    }
  }
}
