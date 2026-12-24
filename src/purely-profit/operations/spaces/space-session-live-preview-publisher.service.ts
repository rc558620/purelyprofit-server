import { Injectable, Logger } from '@nestjs/common';
import {
  SpaceSessionStatus as PrismaSpaceSessionStatus,
  type Prisma,
} from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { RedisService } from '../../../redis/redis.service';
import { RedisLockService } from '../../../redis/redis-lock.service';
import { buildSpaceLivePreviewBroadcastSnapshotKey } from '../../../redis/cache-keys';
import { ConcurrencyLimiter } from '../../../redis/concurrency-limiter.util';
import { ScanOrderingRealtimeService } from '../../../purely-club/scan-ordering/scan-ordering-realtime.service';
import {
  LIVE_PREVIEW_SESSION_INCLUDE,
  computeLivePreviewSnapshot,
  loadLivePreviewVoucherFactsByCode,
  type LivePreviewAmounts,
  type LivePreviewSessionInput,
  type LivePreviewVoucherFactsByCode,
} from './space-session-live-preview.shared';
import { isSpacePackageSession } from './space-session-package-settlement.shared';

/** 上次广播快照缓存 TTL（秒）：覆盖会话最长存活周期，用于进程重启后仍能去重 */
const LIVE_PREVIEW_BROADCAST_SNAPSHOT_TTL_SECONDS = 24 * 60 * 60;

/** 定时广播任务的全局锁：多实例部署时只允许一个实例执行本轮广播 */
const LIVE_PREVIEW_TICK_LOCK_KEY = 'space:live-preview:tick';
/** 默认锁 TTL（秒）；调用方按调度周期通过 options 覆盖 */
const DEFAULT_TICK_LOCK_TTL_SECONDS = 120;

/** 默认单轮广播时间预算（毫秒）：超预算提前收尾，剩余会话留给下一轮 */
const DEFAULT_TICK_BUDGET_MS = 45_000;

/** 按门店处理活跃会话的并发上限，避免单轮广播占满数据库连接 */
const LIVE_PREVIEW_STORE_CONCURRENCY = 4;

export interface PublishLivePreviewOptions {
  /**
   * 是否强制广播。
   * - true：业务写路径提交后必推（即使展示字段与上次相同也推，保证调用方拿得到最新 asOf）；
   * - false：定时任务按「展示字段是否变化」去重，金额未变不重复推送。
   */
  force?: boolean;
}

export interface PublishTickOptions {
  /** 单轮时间预算（毫秒）：超预算提前收尾，避免拖垮下一周期 */
  budgetMs?: number;
  /** 全局锁 TTL（秒）：需大于调度周期，避免长轮次锁过期导致重叠执行 */
  lockTtlSeconds?: number;
}

/** 单门店一轮广播统计（供汇总指标与日志使用） */
interface StoreTickStats {
  candidates: number;
  published: number;
  skipped: number;
  failed: number;
  deferred: number;
}

/**
 * 空间会话实时金额预览发布器。
 *
 * 所有会改变活跃套餐会话金额/展示的业务路径在**事务提交之后**统一调用
 * `publishForSession` 或 `publishFromSessionRecord`，避免推送未提交数据；
 * 定时任务调用 `publishActiveSessionLivePreviews` 处理时间推进。
 *
 * 仅空间套餐会话消费实时预览推送：普通计时/纯消费会话由前端本地计费口径展示，
 * 不参与计算、推送与签名写入。
 */
@Injectable()
export class SpaceSessionLivePreviewPublisherService {
  private readonly logger = new Logger(
    SpaceSessionLivePreviewPublisherService.name,
  );

  constructor(
    private readonly prisma: PrismaService,
    private readonly redisService: RedisService,
    private readonly redisLockService: RedisLockService,
    private readonly realtimeService: ScanOrderingRealtimeService,
  ) {}

  /**
   * 推送单个活跃套餐会话的最新预览（按 ID 回查完整会话）。
   *
   * 会话已结账/空间已软删/非套餐会话时静默跳过；任何异常只降级告警，
   * 不把已提交的业务写入打成失败响应。
   */
  async publishForSession(
    sessionId: number,
    options: PublishLivePreviewOptions = {},
  ): Promise<void> {
    try {
      const session = await this.prisma.spaceSession.findFirst({
        where: {
          id: sessionId,
          status: PrismaSpaceSessionStatus.active,
          space: { deletedAt: null },
          ...buildPackageSessionWhere(),
        },
        include: LIVE_PREVIEW_SESSION_INCLUDE,
      });
      if (!session) return;
      await this.publishComputedSession(
        this.prisma,
        session,
        Date.now(),
        options.force ?? false,
      );
    } catch (error) {
      this.logger.warn(
        `[space-live-preview] publish_failed sessionId=${sessionId} reason=${
          error instanceof Error ? error.name : 'UnknownError'
        }`,
      );
    }
  }

  /**
   * 复用业务事务内已读取的完整会话直接推送预览，省掉二次查库。
   *
   * 调用方必须保证事务已提交；非 active / 非套餐会话静默跳过。
   */
  async publishFromSessionRecord(
    session: LivePreviewSessionInput,
    options: PublishLivePreviewOptions = {},
  ): Promise<void> {
    try {
      if (session.status !== PrismaSpaceSessionStatus.active) return;
      if (!isSpacePackageSession(session)) return;
      await this.publishComputedSession(
        this.prisma,
        session,
        Date.now(),
        options.force ?? false,
      );
    } catch (error) {
      this.logger.warn(
        `[space-live-preview] publish_record_failed sessionId=${session.id} reason=${
          error instanceof Error ? error.name : 'UnknownError'
        }`,
      );
    }
  }

  /**
   * 定时时间推进：遍历在线门店的活跃套餐会话，金额/展示字段有变化才广播。
   *
   * - BullMQ repeatable job 保证同一时刻只有一个 worker 拿到任务，
   *   叠加全局 Redis 锁避免多实例 / 重叠执行导致重复广播；
   * - 只处理存在在线 space-store 订阅的门店；在线态读取失败（null）按全部门店兜底；
   * - 仅套餐会话参与（按毫秒口径计费，时间推进会改变金额）；
   * - 输出结构化汇总日志（候选/推送/跳过/失败/延迟/耗时），便于观测与排障。
   */
  async publishActiveSessionLivePreviews(
    now = Date.now(),
    options: PublishTickOptions = {},
  ): Promise<number> {
    const budgetMs = options.budgetMs ?? DEFAULT_TICK_BUDGET_MS;
    const lockTtlSeconds =
      options.lockTtlSeconds ?? DEFAULT_TICK_LOCK_TTL_SECONDS;
    const lock = await this.redisLockService.acquireLock(
      LIVE_PREVIEW_TICK_LOCK_KEY,
      { ttlSeconds: lockTtlSeconds },
    );
    if (!lock) return 0;

    const startedAt = Date.now();
    try {
      const onlineStoreIds =
        await this.realtimeService.getOnlineSpaceStoreIds(now);
      const presenceDegraded = onlineStoreIds === null;
      if (onlineStoreIds !== null && onlineStoreIds.length === 0) {
        this.logger.debug(
          '[space-live-preview] tick_summary onlineStores=0 storesProcessed=0 candidates=0 published=0 skipped=0 failed=0 deferred=0 presenceDegraded=false durationMs=0',
        );
        return 0;
      }

      // 一次查询取回全部在线门店的候选套餐会话（含 items/renewRecords），
      // 再按门店分组并发处理余额可见的券事实批量查询；避免按门店重复查会话
      const activeSessions = await this.prisma.spaceSession.findMany({
        where: {
          ...buildMinuteCandidateWhere(),
          ...(onlineStoreIds !== null
            ? { storeId: { in: onlineStoreIds } }
            : {}),
        },
        include: LIVE_PREVIEW_SESSION_INCLUDE,
      });
      if (activeSessions.length === 0) {
        this.logger.debug(
          `[space-live-preview] tick_summary onlineStores=${
            presenceDegraded ? -1 : (onlineStoreIds?.length ?? 0)
          } storesProcessed=0 candidates=0 published=0 skipped=0 failed=0 deferred=0 presenceDegraded=${presenceDegraded} durationMs=${
            Date.now() - startedAt
          }`,
        );
        return 0;
      }

      const sessionsByStore = groupSessionsByStore(activeSessions);
      const limiter = new ConcurrencyLimiter(LIVE_PREVIEW_STORE_CONCURRENCY);
      const statsPerStore = await Promise.all(
        Array.from(sessionsByStore.entries()).map(([storeId, sessions]) =>
          limiter.run(() =>
            this.publishStoreSessions(
              storeId,
              sessions,
              now,
              startedAt,
              budgetMs,
            ),
          ),
        ),
      );
      const summary = statsPerStore.reduce<StoreTickStats>(
        (total, stats) => ({
          candidates: total.candidates + stats.candidates,
          published: total.published + stats.published,
          skipped: total.skipped + stats.skipped,
          failed: total.failed + stats.failed,
          deferred: total.deferred + stats.deferred,
        }),
        { candidates: 0, published: 0, skipped: 0, failed: 0, deferred: 0 },
      );
      const durationMs = Date.now() - startedAt;
      const logLine = `[space-live-preview] tick_summary onlineStores=${
        presenceDegraded ? -1 : (onlineStoreIds?.length ?? 0)
      } storesProcessed=${statsPerStore.length} candidates=${
        summary.candidates
      } published=${summary.published} skipped=${summary.skipped} failed=${
        summary.failed
      } deferred=${summary.deferred} presenceDegraded=${presenceDegraded} durationMs=${durationMs}`;
      if (summary.published > 0 || summary.failed > 0 || summary.deferred > 0) {
        this.logger.log(logLine);
      } else {
        this.logger.debug(logLine);
      }
      return summary.published;
    } finally {
      await this.releaseTickLock(lock);
    }
  }

  /** 单个会话计算 + 变更判断 + 发布（单会话写路径复用该流程） */
  private async publishComputedSession(
    prisma: PrismaService,
    session: LivePreviewSessionInput,
    now: number,
    force: boolean,
    voucherFactsByCode?: LivePreviewVoucherFactsByCode,
  ): Promise<boolean> {
    // 仅套餐会话消费实时预览推送；普通计时/纯消费会话由前端本地口径展示
    if (!isSpacePackageSession(session)) return false;
    const snapshot = await computeLivePreviewSnapshot(
      prisma,
      session,
      now,
      voucherFactsByCode,
    );
    const signature = buildSnapshotSignature(snapshot);
    if (!force) {
      const [lastSignature] = await this.readLastSignatures([session.id]);
      if (lastSignature === signature) return false;
    }
    this.realtimeService.publishSpaceSessionLivePreview({
      storeId: session.storeId,
      sessionId: session.id,
      ...snapshot,
    });
    await this.writeLastSignatures([{ sessionId: session.id, signature }]);
    return true;
  }

  /**
   * 按门店批量处理：券事实一次预取、Redis 签名批量读取/写回、
   * 单会话异常按门店汇总日志，避免 Redis 抖动时刷屏。
   */
  private async publishStoreSessions(
    storeId: number,
    sessions: LivePreviewSessionInput[],
    now: number,
    startedAt: number,
    budgetMs: number,
  ): Promise<StoreTickStats> {
    const stats: StoreTickStats = {
      candidates: sessions.length,
      published: 0,
      skipped: 0,
      failed: 0,
      deferred: 0,
    };
    if (sessions.length === 0) return stats;

    const voucherFactsByCode = await loadLivePreviewVoucherFactsByCode(
      this.prisma,
      storeId,
      sessions.map((session) => session.prepaidVoucherCode),
    );
    const candidates: Array<{
      session: (typeof sessions)[number];
      snapshot: LivePreviewAmounts & { asOf: number };
      signature: string;
    }> = [];
    let firstErrorMessage = '';
    let deferred = false;

    for (const session of sessions) {
      if (Date.now() - startedAt > budgetMs) {
        deferred = true;
        break;
      }
      try {
        const snapshot = await computeLivePreviewSnapshot(
          this.prisma,
          session,
          now,
          voucherFactsByCode,
        );
        candidates.push({
          session,
          snapshot,
          signature: buildSnapshotSignature(snapshot),
        });
      } catch (error) {
        stats.failed += 1;
        firstErrorMessage ||=
          error instanceof Error ? error.name : 'UnknownError';
      }
    }
    if (deferred) {
      // 预算用尽的剩余会话（含当前未处理项）留到下一轮
      const processed = candidates.length + stats.failed;
      stats.deferred = Math.max(0, sessions.length - processed);
    }
    if (stats.failed > 0) {
      this.logger.warn(
        `[space-live-preview] store_compute_partial_failed storeId=${storeId} failed=${stats.failed} sample=${firstErrorMessage}`,
      );
    }
    if (candidates.length === 0) return stats;

    const lastSignatures = await this.readLastSignatures(
      candidates.map((candidate) => candidate.session.id),
    );
    const changed = candidates.filter(
      (candidate, index) => lastSignatures[index] !== candidate.signature,
    );
    stats.skipped = candidates.length - changed.length;
    for (const candidate of changed) {
      this.realtimeService.publishSpaceSessionLivePreview({
        storeId: candidate.session.storeId,
        sessionId: candidate.session.id,
        ...candidate.snapshot,
      });
    }
    if (changed.length > 0) {
      await this.writeLastSignatures(
        changed.map((candidate) => ({
          sessionId: candidate.session.id,
          signature: candidate.signature,
        })),
      );
    }
    stats.published = changed.length;
    return stats;
  }

  /** 批量读取上次广播签名（一次 MGET；失败按未去重处理，宁可多推一次不丢更新） */
  private async readLastSignatures(
    sessionIds: number[],
  ): Promise<Array<string | null>> {
    if (sessionIds.length === 0) return [];
    try {
      const keys = sessionIds.map(buildSpaceLivePreviewBroadcastSnapshotKey);
      const replies = await this.redisService.mget(keys);
      return sessionIds.map((_, index) => replies[index] ?? null);
    } catch {
      return sessionIds.map(() => null);
    }
  }

  /** 批量写回上次广播签名（一次 pipeline；失败只告警，最多导致下一轮多推一次） */
  private async writeLastSignatures(
    entries: Array<{ sessionId: number; signature: string }>,
  ): Promise<void> {
    if (entries.length === 0) return;
    try {
      await this.redisService.executePipeline((pipeline) => {
        for (const entry of entries) {
          pipeline.set(
            buildSpaceLivePreviewBroadcastSnapshotKey(entry.sessionId),
            entry.signature,
            'EX',
            LIVE_PREVIEW_BROADCAST_SNAPSHOT_TTL_SECONDS,
          );
        }
      });
    } catch (error) {
      this.logger.warn(
        `[space-live-preview] write_snapshot_failed count=${entries.length} reason=${
          error instanceof Error ? error.name : 'UnknownError'
        }`,
      );
    }
  }

  private async releaseTickLock(
    lock: NonNullable<Awaited<ReturnType<RedisLockService['acquireLock']>>>,
  ): Promise<void> {
    try {
      await this.redisLockService.releaseLock(lock);
    } catch (error) {
      this.logger.warn(
        `[space-live-preview] releaseLock_failed reason=${
          error instanceof Error ? error.name : 'UnknownError'
        }`,
      );
    }
  }
}

/** 去重签名只含展示字段，排除每次都变化的 asOf */
const buildSnapshotSignature = (snapshot: LivePreviewAmounts): string =>
  JSON.stringify({ ...snapshot, asOf: undefined });

/** 套餐会话过滤条件（与 isSpacePackageSession 口径一致） */
const buildPackageSessionWhere = (): Prisma.SpaceSessionWhereInput => ({
  OR: [
    { voucherOrderId: { not: null } },
    { packageSpacePolicy: { not: null } },
  ],
});

/**
 * 定时任务候选条件：活跃、空间未软删、且为空间套餐会话。
 *
 * 普通计时/纯消费会话由前端本地口径展示，不消费实时预览推送；
 * 套餐会话按毫秒口径实时计费，时间推进会改变金额，才需要定时补推。
 */
const buildMinuteCandidateWhere = (): Prisma.SpaceSessionWhereInput => ({
  status: PrismaSpaceSessionStatus.active,
  space: { deletedAt: null },
  ...buildPackageSessionWhere(),
});

const groupSessionsByStore = (
  sessions: LivePreviewSessionInput[],
): Map<number, LivePreviewSessionInput[]> => {
  const grouped = new Map<number, LivePreviewSessionInput[]>();
  for (const session of sessions) {
    const rows = grouped.get(session.storeId) ?? [];
    rows.push(session);
    grouped.set(session.storeId, rows);
  }
  return grouped;
};
