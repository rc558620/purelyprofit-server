import { Prisma } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import { getShanghaiDayStartMs } from '../../shared/shanghai-time.utils';
import { MEMBER_ONLINE_WINDOW_MS } from '../membership/membership.constants';
import { ONLINE_TREND_HOURS } from './dashboard.constants';
import type {
  PulseHomeOnlineBucketRow,
  PulseHomeOnlineCounts,
  PulseHomeOnlineStats,
} from './dashboard-home.query.types';
import { DAY_MS, HOUR_MS } from './dashboard-time.utils';

/** 个人端账号登录邮箱前缀（与 `resolveProductAccountScopeFromEmail` 同口径）。 */
const CLUB_LOGIN_EMAIL_PREFIXES = [
  'club_phone_',
  'club_account_',
  'club_wechat_',
] as const;

const EMPTY_ONLINE_COUNTS: PulseHomeOnlineCounts = {
  onlineTotal: 0,
  onlineClub: 0,
  todayActive: 0,
  yesterdayActive: 0,
};

/** 在线统计的时间窗口参数，全部在 JS 侧算好后参数化下推 SQL。 */
interface OnlineStatsWindows {
  now: Date;
  todayStartMs: number;
  yesterdayStartMs: number;
  trendStartMs: number;
  onlineWindowStartMs: number;
  minStartMs: number;
  yesterdayCompareEndMs: number;
}

function buildOnlineStatsWindows(now: Date): OnlineStatsWindows {
  const nowMs = now.getTime();
  const todayStartMs = getShanghaiDayStartMs(nowMs);
  const yesterdayStartMs = todayStartMs - DAY_MS;
  const trendStartMs = nowMs - ONLINE_TREND_HOURS * HOUR_MS;
  const onlineWindowStartMs = nowMs - MEMBER_ONLINE_WINDOW_MS;

  return {
    now,
    todayStartMs,
    yesterdayStartMs,
    trendStartMs,
    onlineWindowStartMs,
    minStartMs: Math.min(yesterdayStartMs, trendStartMs, onlineWindowStartMs),
    // 昨日对比窗口按「今日已流逝时长」截断，保证与今日同一时刻口径可比
    yesterdayCompareEndMs: yesterdayStartMs + (nowMs - todayStartMs),
  };
}

/** 个人端账号判定谓词：邮箱前缀命中任一即视为 club 在线。 */
function buildClubPredicate(): Prisma.Sql {
  return Prisma.join(
    CLUB_LOGIN_EMAIL_PREFIXES.map(
      (prefix) => Prisma.sql`starts_with(lower(btrim(email)), ${prefix})`,
    ),
    ' OR ',
  );
}

/** 在线统计原始行：标量计数 + SQL 聚合好的小时桶 JSON。 */
interface OnlineStatsRawRow {
  onlineTotal: number;
  onlineClub: number;
  todayActive: number;
  yesterdayActive: number;
  buckets: PulseHomeOnlineBucketRow[];
}

/**
 * 在线统计 SQL：一条 CTE 同时产出标量 count 与分桶聚合。
 * - CTE active_users：用 WHERE 筛出活跃用户范围（minStartMs ~ now），只扫一遍；
 * - scalar_counts：从 CTE 做 `COUNT(*) FILTER (...)` 产出 4 个标量；
 * - bucket_counts：从 CTE 做 `GROUP BY todayBucket, trendBucket` 产出最多 ~48 行。
 */
function buildOnlineStatsQuery(
  w: OnlineStatsWindows,
  clubPredicate: Prisma.Sql,
): Prisma.Sql {
  return Prisma.sql`WITH active_users AS (
      SELECT
        last_active_at,
        email,
        floor((extract(epoch from last_active_at) * 1000 - ${BigInt(w.todayStartMs)}) / 3600000)::int AS "todayBucket",
        floor((extract(epoch from last_active_at) * 1000 - ${BigInt(w.trendStartMs)}) / 3600000)::int AS "trendBucket"
      FROM users
      WHERE last_active_at >= ${new Date(w.minStartMs)}
        AND last_active_at <= ${w.now}
    ),
    scalar_counts AS (
      SELECT
        COUNT(*) FILTER (
          WHERE last_active_at >= ${new Date(w.onlineWindowStartMs)}
        )::int AS "onlineTotal",
        COUNT(*) FILTER (
          WHERE last_active_at >= ${new Date(w.onlineWindowStartMs)}
            AND (${clubPredicate})
        )::int AS "onlineClub",
        COUNT(*) FILTER (
          WHERE last_active_at >= ${new Date(w.todayStartMs)}
            AND last_active_at <= ${w.now}
        )::int AS "todayActive",
        COUNT(*) FILTER (
          WHERE last_active_at >= ${new Date(w.yesterdayStartMs)}
            AND last_active_at < ${new Date(w.yesterdayCompareEndMs)}
        )::int AS "yesterdayActive"
      FROM active_users
    ),
    bucket_counts AS (
      SELECT "todayBucket", "trendBucket", COUNT(*)::int AS "count"
      FROM active_users
      GROUP BY 1, 2
    )
    SELECT
      sc."onlineTotal",
      sc."onlineClub",
      sc."todayActive",
      sc."yesterdayActive",
      COALESCE(
        json_agg(
          json_build_object(
            'todayBucket', bc."todayBucket",
            'trendBucket', bc."trendBucket",
            'count', bc."count"
          )
        ),
        '[]'::json
      ) AS "buckets"
    FROM scalar_counts sc
    LEFT JOIN bucket_counts bc ON TRUE
    GROUP BY sc."onlineTotal", sc."onlineClub", sc."todayActive", sc."yesterdayActive"`;
}

/**
 * 在线统计：实时在线 / 今日 / 昨日 / 今日峰值 / 趋势。
 *
 * 五项口径全部下推 SQL，用一条 CTE 查询同时产出标量 count 与分桶聚合；
 * 相比原方案拆成两条并发 SQL 各自扫一遍 users 表，这里只扫一遍。
 * PostgreSQL 12+ 可将 CTE inline 优化。
 */
export async function queryOnlineStats(
  prisma: PrismaService,
  now: Date,
): Promise<PulseHomeOnlineStats> {
  const windows = buildOnlineStatsWindows(now);
  const query = buildOnlineStatsQuery(windows, buildClubPredicate());
  const rows = await prisma.$queryRaw<OnlineStatsRawRow[]>(query);

  const row = rows[0];
  if (!row) {
    return { counts: EMPTY_ONLINE_COUNTS, buckets: [] };
  }

  return {
    counts: {
      onlineTotal: row.onlineTotal,
      onlineClub: row.onlineClub,
      todayActive: row.todayActive,
      yesterdayActive: row.yesterdayActive,
    },
    buckets: Array.isArray(row.buckets) ? row.buckets : [],
  };
}
