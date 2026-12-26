/**
 * 空间实时预览定时轮次：单门店候选会话计算、签名去重与批量/逐条发布编排。
 * 从 `space-session-live-preview-publisher.service.ts` 拆出，控制文件与函数行数。
 */
import type { Logger } from '@nestjs/common';
import {
  SpaceSessionStatus as PrismaSpaceSessionStatus,
  type Prisma,
} from '@prisma/client';
import type { PrismaService } from '../../../prisma/prisma.service';
import type { ScanOrderingRealtimeService } from '../../../purely-club/scan-ordering/scan-ordering-realtime.service';
import type { SpaceSessionLivePreviewPayload } from '../../../purely-club/scan-ordering/scan-ordering-realtime.types';
import {
  computeLivePreviewSnapshot,
  loadLivePreviewVoucherFactsByCode,
  type LivePreviewAmounts,
  type LivePreviewSessionInput,
  type LivePreviewVoucherFactsByCode,
} from './space-session-live-preview.shared';

export interface StoreTickStats {
  candidates: number;
  published: number;
  skipped: number;
  failed: number;
  deferred: number;
}

interface StoreTickCandidate {
  session: LivePreviewSessionInput;
  snapshot: LivePreviewAmounts & { asOf: number };
  signature: string;
}

interface ComputeCandidatesInput {
  startedAt: number;
  budgetMs: number;
  now: number;
}

interface ComputeCandidatesResult {
  candidates: StoreTickCandidate[];
  failed: number;
  deferred: number;
  firstErrorMessage: string;
}

export interface PublishStoreSessionsTickDeps {
  prisma: PrismaService;
  logger: Logger;
  realtimeService: Pick<
    ScanOrderingRealtimeService,
    'publishSpaceSessionLivePreview' | 'publishSpaceSessionLivePreviewBatch'
  >;
  storeId: number;
  sessions: LivePreviewSessionInput[];
  now: number;
  startedAt: number;
  budgetMs: number;
  batchEnabled: boolean;
  readLastSignatures: (sessionIds: number[]) => Promise<Array<string | null>>;
  writeLastSignatures: (
    entries: Array<{ sessionId: number; signature: string }>,
  ) => Promise<void>;
}

/** 去重签名只含展示字段，排除每次都变化的 asOf */
export const buildSnapshotSignature = (snapshot: LivePreviewAmounts): string =>
  JSON.stringify({ ...snapshot, asOf: undefined });

/** 套餐会话过滤条件（与 isSpacePackageSession 口径一致） */
export const buildPackageSessionWhere = (): Prisma.SpaceSessionWhereInput => ({
  OR: [
    { voucherOrderId: { not: null } },
    { packageSpacePolicy: { not: null } },
  ],
});

/**
 * 定时任务候选条件：活跃、空间未软删、且为空间套餐会话。
 * 普通计时/纯消费会话由前端本地口径展示，不消费实时预览推送。
 */
export const buildMinuteCandidateWhere = (): Prisma.SpaceSessionWhereInput => ({
  status: PrismaSpaceSessionStatus.active,
  space: { deletedAt: null },
  ...buildPackageSessionWhere(),
});

export const groupSessionsByStore = (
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

export const publishStoreSessionsTick = async (
  deps: PublishStoreSessionsTickDeps,
): Promise<StoreTickStats> => {
  const { storeId, sessions, logger } = deps;
  const stats: StoreTickStats = {
    candidates: sessions.length,
    published: 0,
    skipped: 0,
    failed: 0,
    deferred: 0,
  };
  if (sessions.length === 0) return stats;

  const voucherFactsByCode = await loadLivePreviewVoucherFactsByCode(
    deps.prisma,
    storeId,
    sessions.map((session) => session.prepaidVoucherCode),
  );
  const computed = await computeStoreCandidates(
    deps.prisma,
    sessions,
    voucherFactsByCode,
    {
      startedAt: deps.startedAt,
      budgetMs: deps.budgetMs,
      now: deps.now,
    },
  );
  stats.failed = computed.failed;
  stats.deferred = computed.deferred;
  if (computed.failed > 0) {
    logger.warn(
      `[space-live-preview] store_compute_partial_failed storeId=${storeId} failed=${computed.failed} sample=${computed.firstErrorMessage}`,
    );
  }
  if (computed.candidates.length === 0) return stats;

  const lastSignatures = await deps.readLastSignatures(
    computed.candidates.map((candidate) => candidate.session.id),
  );
  const changed = computed.candidates.filter(
    (candidate, index) => lastSignatures[index] !== candidate.signature,
  );
  stats.skipped = computed.candidates.length - changed.length;
  if (changed.length === 0) return stats;

  publishChangedPreviews(
    deps,
    storeId,
    changed.map((candidate) => ({
      storeId: candidate.session.storeId,
      sessionId: candidate.session.id,
      ...candidate.snapshot,
    })),
  );
  // 先发布、后写签名：宁可多推一次也不丢更新
  await deps.writeLastSignatures(
    changed.map((candidate) => ({
      sessionId: candidate.session.id,
      signature: candidate.signature,
    })),
  );
  stats.published = changed.length;
  return stats;
};

const computeStoreCandidates = async (
  prisma: PrismaService,
  sessions: LivePreviewSessionInput[],
  voucherFactsByCode: LivePreviewVoucherFactsByCode,
  input: ComputeCandidatesInput,
): Promise<ComputeCandidatesResult> => {
  const candidates: StoreTickCandidate[] = [];
  let failed = 0;
  let deferred = false;
  let firstErrorMessage = '';

  for (const session of sessions) {
    if (Date.now() - input.startedAt > input.budgetMs) {
      deferred = true;
      break;
    }
    try {
      const snapshot = await computeLivePreviewSnapshot(
        prisma,
        session,
        input.now,
        voucherFactsByCode,
      );
      candidates.push({
        session,
        snapshot,
        signature: buildSnapshotSignature(snapshot),
      });
    } catch (error) {
      failed += 1;
      firstErrorMessage ||=
        error instanceof Error ? error.name : 'UnknownError';
    }
  }
  const processed = candidates.length + failed;
  return {
    candidates,
    failed,
    deferred: deferred ? Math.max(0, sessions.length - processed) : 0,
    firstErrorMessage,
  };
};

const publishChangedPreviews = (
  deps: PublishStoreSessionsTickDeps,
  storeId: number,
  items: SpaceSessionLivePreviewPayload[],
): void => {
  if (deps.batchEnabled) {
    deps.realtimeService.publishSpaceSessionLivePreviewBatch(storeId, items);
    return;
  }
  for (const item of items) {
    deps.realtimeService.publishSpaceSessionLivePreview(item);
  }
};
