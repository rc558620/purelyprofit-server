/**
 * 空间实时预览（live-preview）性能基准：量化「优化前 / 优化后」的依赖开销。
 *
 * 口径：离线 IO 口径（不连真实库/Redis），用 FakePrisma / FakeRedis 记录每次
 * 查询/Redis 往返次数，并注入固定延迟（PG 单次查询默认 5ms、Redis RTT 默认 2ms）。
 * 并发发出的调用会重叠等待，串行调用会累加，因此测出的耗时等价于
 * 「依赖跳数 × 每跳延迟」。
 *
 * 覆盖两个场景：
 *  1. 定时广播任务一轮（10 门店 × 10 套餐会话 + 20 普通计时会话 = 300 活跃会话）：
 *     改前：一次全量会话查询 + 逐会话券查询（100 次）+ 逐会话 GET/SET 签名（600 次 RTT）；
 *     改后：在线门店过滤 + 仅套餐候选 + 单次会话查询 + 每门店批量券查询 + MGET/pipeline。
 *  2. 首屏快照批量预览券查询（单店 10 个带券套餐会话）：
 *     改前：逐会话券反查（10 次 findFirst）；
 *     改后：一次券事实批量查询（1 次 findMany）。
 *
 * 运行：node -r ts-node/register/transpile-only scripts/bench-space-live-preview.ts
 * 参数：--stores=10 --package-per-store=10 --normal-per-store=20 --db-query=5 --redis-rtt=2 --samples=3
 */

import { ConfigService } from '@nestjs/config';
import { SpaceBillingMode, SpaceSessionStatus } from '@prisma/client';
import { SpaceSessionLivePreviewPublisherService } from '../src/purely-profit/operations/spaces/space-session-live-preview-publisher.service';
import { SpaceSessionPreviewService } from '../src/purely-profit/operations/spaces/space-session-preview.service';
import { computeLivePreviewSnapshot } from '../src/purely-profit/operations/spaces/space-session-live-preview.shared';
import { createSpaceSessionRecord } from '../src/purely-profit/operations/spaces/space-session.spec-helpers';

const readArgNumber = (name: string, fallback: number): number => {
  const prefix = `--${name}=`;
  const matched = process.argv.find((arg) => arg.startsWith(prefix));
  if (!matched) return fallback;
  const parsed = Number(matched.slice(prefix.length));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const STORE_COUNT = readArgNumber('stores', 10);
const PACKAGE_PER_STORE = readArgNumber('package-per-store', 10);
const NORMAL_PER_STORE = readArgNumber('normal-per-store', 20);
const DB_QUERY_MS = readArgNumber('db-query', 5);
const REDIS_RTT_MS = readArgNumber('redis-rtt', 2);
const SAMPLES = readArgNumber('samples', 3);

const NOW = new Date('2026-12-22T12:00:00+08:00').getTime();
const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const counters = { dbQueries: 0, redisRoundTrips: 0 };
const resetCounters = (): void => {
  counters.dbQueries = 0;
  counters.redisRoundTrips = 0;
};

const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};

type SessionRow = Record<string, unknown> & { id: number; storeId: number };

const buildDataset = (): {
  sessions: SessionRow[];
  vouchers: Array<Record<string, unknown>>;
} => {
  const sessions: SessionRow[] = [];
  const vouchers: Array<Record<string, unknown>> = [];
  let sessionId = 1;
  for (let storeId = 1; storeId <= STORE_COUNT; storeId += 1) {
    for (let i = 0; i < PACKAGE_PER_STORE; i += 1) {
      const id = sessionId++;
      const code = `VC-${storeId}-${i}`;
      vouchers.push({
        storeId,
        voucherCode: code,
        productName: `团购套餐${i}`,
        productPrice: 39800,
        productCostPrice: 12000,
      });
      sessions.push({
        ...createSpaceSessionRecord(),
        id,
        storeId,
        spaceId: storeId * 100 + i,
        startTime: new Date(NOW - (30 + i) * 60 * 1000),
        billingMode: SpaceBillingMode.mixed,
        hourlyRate: 6000,
        voucherOrderId: 5000 + id,
        packageSpacePolicy: 'separately_timed',
        packageIncludedMinutes: 0,
        packageHourlyRateFen: 6000,
        packagePaidAmountFen: 39800,
        packageCostFen: 12000,
        packageNameSnapshot: '欢聚套餐',
        prepaidVoucherCode: code,
        sessionItems: [],
        sessionRenewRecords: [],
        itemsCost: 0,
      });
    }
    for (let i = 0; i < NORMAL_PER_STORE; i += 1) {
      const id = sessionId++;
      sessions.push({
        ...createSpaceSessionRecord(),
        id,
        storeId,
        spaceId: storeId * 100 + 50 + i,
        startTime: new Date(NOW - (40 + i) * 60 * 1000),
        billingMode: SpaceBillingMode.timed,
        hourlyRate: 6000,
        voucherOrderId: null,
        packageSpacePolicy: null,
        prepaidVoucherCode: null,
        sessionItems: [],
        sessionRenewRecords: [],
        itemsCost: 0,
      });
    }
  }
  return { sessions, vouchers };
};

class FakePrisma {
  constructor(
    private readonly sessions: SessionRow[],
    private readonly vouchers: Array<Record<string, unknown>>,
  ) {}

  private async tap<T>(result: T): Promise<T> {
    counters.dbQueries += 1;
    await sleep(DB_QUERY_MS);
    return result;
  }

  readonly spaceSession = {
    findFirst: async (): Promise<unknown> => this.tap(null),
    findMany: async (args?: {
      where?: {
        storeId?: { in?: number[] };
        OR?: unknown[];
        status?: unknown;
      };
    }): Promise<SessionRow[]> => {
      let rows = this.sessions;
      const inStores = args?.where?.storeId?.in;
      if (Array.isArray(inStores)) {
        rows = rows.filter((row) => inStores.includes(row.storeId));
      }
      if (Array.isArray(args?.where?.OR)) {
        rows = rows.filter(
          (row) => row.voucherOrderId != null || row.packageSpacePolicy != null,
        );
      }
      return this.tap(rows);
    },
  };

  readonly clubVoucherOrder = {
    findMany: async (args: {
      where?: { storeId?: number; voucherCode?: { in?: string[] } };
    }): Promise<Array<Record<string, unknown>>> => {
      const storeId = args?.where?.storeId;
      const codes = args?.where?.voucherCode?.in ?? [];
      const rows = this.vouchers.filter(
        (row) =>
          row.storeId === storeId && codes.includes(String(row.voucherCode)),
      );
      return this.tap(rows);
    },
    findFirst: async (args: {
      where?: { storeId?: number; voucherCode?: string };
    }): Promise<unknown> => {
      const hit =
        this.vouchers.find(
          (row) =>
            row.storeId === args?.where?.storeId &&
            row.voucherCode === args?.where?.voucherCode,
        ) ?? null;
      return this.tap(hit);
    },
  };
}

class FakeRedis {
  private readonly strings = new Map<string, string>();
  private readonly zsets = new Map<string, Map<string, number>>();

  private async rtt(): Promise<void> {
    counters.redisRoundTrips += 1;
    await sleep(REDIS_RTT_MS);
  }

  seedPresence(entries: Array<{ member: string; score: number }>): void {
    const set = new Map<string, number>();
    entries.forEach((entry) => set.set(entry.member, entry.score));
    this.zsets.set('profit:spaces:space-store-presence', set);
  }

  async mget(keys: string[]): Promise<Array<string | null>> {
    await this.rtt();
    return keys.map((key) => this.strings.get(key) ?? null);
  }

  async executePipeline(
    build: (pipeline: { set: (...args: unknown[]) => void }) => void,
  ): Promise<void> {
    await this.rtt();
    const writes: Array<[string, string]> = [];
    build({
      set: (...args: unknown[]) => writes.push(args as [string, string]),
    });
    writes.forEach(([key, value]) => this.strings.set(key, value));
  }

  async get(key: string): Promise<string | null> {
    await this.rtt();
    return this.strings.get(key) ?? null;
  }

  async set(key: string, value: string): Promise<void> {
    await this.rtt();
    this.strings.set(key, value);
  }

  async zremrangebyscore(
    key: string,
    min: string | number,
    max: string | number,
  ): Promise<number> {
    await this.rtt();
    const set = this.zsets.get(key);
    if (!set) return 0;
    const lower = min === '-inf' ? -Infinity : Number(min);
    const upper = max === '+inf' ? Infinity : Number(max);
    let removed = 0;
    for (const [member, score] of [...set.entries()]) {
      if (score >= lower && score <= upper) {
        set.delete(member);
        removed += 1;
      }
    }
    return removed;
  }

  async zrange(key: string, start: number, stop: number): Promise<string[]> {
    await this.rtt();
    const set = this.zsets.get(key);
    if (!set) return [];
    const members = [...set.entries()]
      .sort((left, right) => left[1] - right[1])
      .map(([member]) => member);
    return members.slice(start, stop === -1 ? undefined : stop + 1);
  }

  async zadd(): Promise<void> {
    await this.rtt();
  }

  async zrem(): Promise<number> {
    await this.rtt();
    return 1;
  }

  async zcard(): Promise<number> {
    await this.rtt();
    return 0;
  }
}

const createFakeRealtime = (redis: FakeRedis): Record<string, unknown> => ({
  getOnlineSpaceStoreIds: async (now: number): Promise<number[] | null> => {
    await redis.zremrangebyscore(
      'profit:spaces:space-store-presence',
      '-inf',
      now,
    );
    const members = await redis.zrange(
      'profit:spaces:space-store-presence',
      0,
      -1,
    );
    const storeIds = new Set<number>();
    for (const member of members) {
      const storeId = Number.parseInt(member.split(':')[0] ?? '', 10);
      if (Number.isInteger(storeId)) storeIds.add(storeId);
    }
    return Array.from(storeIds);
  },
  publishSpaceSessionLivePreview: (): void => undefined,
  publishSpaceSessionLivePreviewBatch: (): void => undefined,
});

const createLock = (): Record<string, unknown> => ({
  acquireLock: (): Promise<Record<string, unknown>> =>
    Promise.resolve({
      resource: 'space:live-preview:tick',
      token: 'token',
      key: 'distributed-lock:space:live-preview:tick',
    }),
  releaseLock: (): Promise<void> => Promise.resolve(),
});

interface ScenarioResult {
  label: string;
  dbQueries: number;
  redisRoundTrips: number;
  medianMs: number;
}

const measure = async (
  label: string,
  runOnce: () => Promise<void>,
): Promise<ScenarioResult> => {
  const durations: number[] = [];
  let dbQueries = 0;
  let redisRoundTrips = 0;
  for (let sample = 0; sample < SAMPLES; sample += 1) {
    resetCounters();
    const startedAt = Date.now();
    await runOnce();
    durations.push(Date.now() - startedAt);
    dbQueries = counters.dbQueries;
    redisRoundTrips = counters.redisRoundTrips;
  }
  return {
    label,
    dbQueries,
    redisRoundTrips,
    medianMs: median(durations),
  };
};

const seedPresence = (redis: FakeRedis): void => {
  redis.seedPresence(
    Array.from({ length: STORE_COUNT }, (_, index) => ({
      member: `${index + 1}:socket-${index + 1}`,
      score: NOW + 15 * 60 * 1000,
    })),
  );
};

const main = async (): Promise<void> => {
  const dataset = buildDataset();
  const results: ScenarioResult[] = [];

  // 场景 1 · 改前：全量活跃会话 + 逐会话券反查 + 逐会话签名 GET/SET
  results.push(
    await measure(
      '定时任务一轮 · 改前（全量会话 + 逐会话券查询/签名 GET-SET）',
      async () => {
        const prisma = new FakePrisma(dataset.sessions, dataset.vouchers);
        const redis = new FakeRedis();
        const rows = await prisma.spaceSession.findMany({
          where: { status: SpaceSessionStatus.active },
        });
        for (const row of rows) {
          await computeLivePreviewSnapshot(prisma as never, row as never, NOW);
          const key = `profit:spaces:live-preview:broadcast:session:${row.id}`;
          await redis.get(key);
          await redis.set(key, 'signature');
        }
      },
    ),
  );

  // 场景 1 · 改后：在线门店过滤 + 仅套餐候选 + 单次会话查询 + 每门店批量券 + MGET/pipeline
  results.push(
    await measure(
      '定时任务一轮 · 改后（在线门店 + 套餐候选 + 批量券 + MGET/pipeline）',
      async () => {
        const prisma = new FakePrisma(dataset.sessions, dataset.vouchers);
        const redis = new FakeRedis();
        seedPresence(redis);
        const publisher = new SpaceSessionLivePreviewPublisherService(
          prisma as never,
          redis as never,
          createLock() as never,
          createFakeRealtime(redis) as never,
          { get: () => true } as unknown as ConfigService,
        );
        await publisher.publishActiveSessionLivePreviews(NOW, {
          budgetMs: 25_000,
          lockTtlSeconds: 60,
        });
      },
    ),
  );

  // 场景 2 · 首屏快照带券套餐批量预览：改前逐会话券反查 vs 改后单次批量查询
  const storeOneSessions = dataset.sessions.filter(
    (row) => row.storeId === 1 && row.packageSpacePolicy != null,
  );
  const storeOneVouchers = dataset.vouchers.filter((row) => row.storeId === 1);

  results.push(
    await measure(
      '首屏快照预览 · 改前（逐会话券反查 N 次 findFirst）',
      async () => {
        const prisma = new FakePrisma(storeOneSessions, storeOneVouchers);
        const rows = await prisma.spaceSession.findMany({
          where: { storeId: { in: [1] }, OR: [{}] },
        });
        for (const row of rows) {
          await computeLivePreviewSnapshot(prisma as never, row as never, NOW);
        }
      },
    ),
  );

  results.push(
    await measure('首屏快照预览 · 改后（一次券事实批量查询）', async () => {
      const prisma = new FakePrisma(storeOneSessions, storeOneVouchers);
      const preview = new SpaceSessionPreviewService(
        prisma as never,
        {
          ensureCanAccessStore: (): Promise<void> => Promise.resolve(),
        } as never,
        {
          getOrLoadRefreshableJson: (): Promise<never> =>
            Promise.reject(new Error('batch preview should not hit cache')),
        } as never,
      );
      await preview.getLivePreviewsForSessions(
        1,
        storeOneSessions.map((row) => row.id),
        NOW,
      );
    }),
  );

  console.log(
    `\n数据集：${STORE_COUNT} 门店 × (${PACKAGE_PER_STORE} 套餐券会话 + ${NORMAL_PER_STORE} 普通计时会话) = ${dataset.sessions.length} 活跃会话`,
  );
  console.log(
    `模拟延迟：PG 单次查询 ${DB_QUERY_MS}ms / Redis RTT ${REDIS_RTT_MS}ms；每场景 ${SAMPLES} 次采样取中位数（不含全局锁开销）\n`,
  );
  console.table(
    results.map((row) => ({
      场景: row.label,
      'PG 查询数': row.dbQueries,
      'Redis 往返次数': row.redisRoundTrips,
      '中位耗时(ms)': Number(row.medianMs.toFixed(1)),
    })),
  );

  for (let i = 0; i < results.length; i += 2) {
    const before = results[i];
    const after = results[i + 1];
    if (!before || !after) continue;
    const name = before.label.replace(/ · 改前.*$/, '');
    console.log(
      `${name}：` +
        `PG 查询 ${before.dbQueries} → ${after.dbQueries}，` +
        `Redis 往返 ${before.redisRoundTrips} → ${after.redisRoundTrips}，` +
        `耗时 ${before.medianMs.toFixed(1)}ms → ${after.medianMs.toFixed(1)}ms`,
    );
  }
};

void main();
