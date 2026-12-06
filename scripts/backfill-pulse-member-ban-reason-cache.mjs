/**
 * 封禁缓存回填脚本（Redis key：pulse:membership:admin:member:{storeId}:ban-reason）
 *
 * ── 背景 ──────────────────────────────────────────────────────────────────
 *
 *   封禁事实源是库表 `pulse_member_states`，但鉴权热路径（AuthBanGuardService）
 *   读的是 Redis。重构期间封禁只写库、不写缓存，导致「Pulse 显示已封禁」的门店
 *   仍能正常登录（缓存里没有原因 = 判定为未封禁）。
 *
 *   代码已修复为「写库同时写缓存」，本脚本负责补齐**存量**：
 *   1. 库里已封禁、Redis 无缓存的 → 补写缓存；
 *   2. 库里已解封、Redis 仍残留原因的脏 key → 删除。
 *
 * ── 用法 ──────────────────────────────────────────────────────────────────
 *
 *   pnpm membership:backfill-ban-cache                          # dry-run（默认只读）
 *   pnpm membership:backfill-ban-cache -- --apply               # 写 Redis
 *   pnpm membership:backfill-ban-cache -- --apply \
 *     --database-url=postgres://... --redis-host=... --redis-port=6379 --redis-password=...
 *
 *   未显式传参时读取仓库根目录 .env 的 DATABASE_URL / REDIS_HOST / REDIS_PORT /
 *   REDIS_PASSWORD / REDIS_DB。
 *
 * ── 安全保证 ──────────────────────────────────────────────────────────────
 *
 *   - 默认 dry-run，只有 --apply 才写 Redis；
 *   - 只操作上面这一个 key 前缀，不碰其他缓存；
 *   - 幂等：重复执行结果一致。
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import Redis from 'ioredis';
import pg from 'pg';

const __dirname = dirname(fileURLToPath(import.meta.url));

/** 与 src/purely-profit/auth/auth.constants.ts 保持一致 */
const BAN_REASON_KEY_PREFIX = 'pulse:membership:admin:member:';
const BAN_REASON_TTL_SECONDS = 30 * 24 * 60 * 60;

const isApply = process.argv.includes('--apply');

// ─── 配置解析 ─────────────────────────────────────────────────────────────

function loadEnvFile(envPath) {
  if (!existsSync(envPath)) {
    return;
  }

  for (const line of readFileSync(envPath, 'utf-8').split('\n')) {
    const matched = /^([A-Z0-9_]+)\s*=\s*["']?(.*?)["']?\s*$/.exec(line.trim());
    if (matched && !process.env[matched[1]]) {
      process.env[matched[1]] = matched[2];
    }
  }
}

function readArg(name) {
  const matched = process.argv.find((arg) => arg.startsWith(`--${name}=`));
  return matched === undefined
    ? undefined
    : matched.slice(name.length + 3).trim();
}

function resolveDatabaseUrl() {
  const value = readArg('database-url') ?? process.env.DATABASE_URL?.trim();
  if (!value) {
    throw new Error(
      '缺少 DATABASE_URL，请通过 --database-url=... 指定或写入 .env',
    );
  }
  return value;
}

function resolveRedisOptions() {
  return {
    host: readArg('redis-host') ?? process.env.REDIS_HOST ?? 'localhost',
    port: Number(readArg('redis-port') ?? process.env.REDIS_PORT ?? 6379),
    password:
      readArg('redis-password') ?? process.env.REDIS_PASSWORD ?? undefined,
    db: Number(readArg('redis-db') ?? process.env.REDIS_DB ?? 0),
  };
}

function describeTargetDatabase(databaseUrl) {
  try {
    const parsed = new URL(databaseUrl);
    return `${parsed.host}${parsed.pathname}`;
  } catch {
    return '(无法解析连接串)';
  }
}

// ─── key 解析 ─────────────────────────────────────────────────────────────

function buildBanReasonKey(storeId) {
  return `${BAN_REASON_KEY_PREFIX}${storeId}:ban-reason`;
}

function parseStoreId(key) {
  const matched = /:(\d+):ban-reason$/.exec(key);
  return matched === null ? null : Number(matched[1]);
}

async function scanBanReasonKeys(redis) {
  let cursor = '0';
  const keys = [];

  do {
    const [nextCursor, batch] = await redis.scan(
      cursor,
      'MATCH',
      `${BAN_REASON_KEY_PREFIX}*:ban-reason`,
      'COUNT',
      200,
    );
    cursor = nextCursor;
    keys.push(...batch);
  } while (cursor !== '0');

  return keys;
}

// ─── 主流程 ───────────────────────────────────────────────────────────────

async function main() {
  loadEnvFile(resolve(__dirname, '../.env'));

  const databaseUrl = resolveDatabaseUrl();
  const redisOptions = resolveRedisOptions();

  console.log(`数据库：${describeTargetDatabase(databaseUrl)}`);
  console.log(
    `Redis ：${redisOptions.host}:${redisOptions.port}/db${redisOptions.db}`,
  );
  console.log(`模式  ：${isApply ? 'APPLY（写 Redis）' : 'DRY-RUN（只读）'}`);
  console.log('');

  const pool = new pg.Pool({ connectionString: databaseUrl });
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  const redis = new Redis(redisOptions);

  try {
    const rows = await prisma.pulseMemberState.findMany({
      where: { banReason: { not: null } },
      select: { storeId: true, banReason: true, bannedAt: true },
      orderBy: { storeId: 'asc' },
    });

    const bannedInDb = new Map(
      rows
        .filter((row) => (row.banReason ?? '').trim() !== '')
        .map((row) => [row.storeId, row.banReason.trim()]),
    );

    const keysInRedis = await scanBanReasonKeys(redis);
    const storeIdsInRedis = new Set(
      keysInRedis.map(parseStoreId).filter((id) => id !== null),
    );

    const missing = [...bannedInDb.keys()].filter(
      (storeId) => !storeIdsInRedis.has(storeId),
    );
    const stale = [...storeIdsInRedis].filter(
      (storeId) => !bannedInDb.has(storeId),
    );

    console.log(
      `库内已封禁门店：${bannedInDb.size} 家；Redis 现有封禁 key：${storeIdsInRedis.size} 个`,
    );
    console.log('');

    if (missing.length > 0) {
      console.log(`【需要补写】${missing.length} 家（库已封禁，缓存缺失）：`);
      for (const storeId of missing) {
        console.log(`  - 门店 ${storeId}：${bannedInDb.get(storeId)}`);
      }
    } else {
      console.log('【需要补写】无，缓存与库一致。');
    }

    if (stale.length > 0) {
      console.log('');
      console.log(`【需要清理】${stale.length} 家（库已解封，缓存残留）：`);
      for (const storeId of stale) {
        console.log(`  - 门店 ${storeId}`);
      }
    }

    if (missing.length === 0 && stale.length === 0) {
      console.log('');
      console.log('无需处理。');
      return;
    }

    console.log('');
    if (!isApply) {
      console.log(
        '以上为 dry-run 结果，未写入 Redis。确认后追加 --apply 执行。',
      );
      return;
    }

    const pipeline = redis.pipeline();
    for (const storeId of missing) {
      pipeline.set(
        buildBanReasonKey(storeId),
        JSON.stringify(bannedInDb.get(storeId)),
        'EX',
        BAN_REASON_TTL_SECONDS,
      );
    }
    for (const storeId of stale) {
      pipeline.del(buildBanReasonKey(storeId));
    }
    await pipeline.exec();

    console.log(
      `完成：补写 ${missing.length} 个封禁缓存，清理 ${stale.length} 个脏缓存。`,
    );
  } finally {
    await prisma.$disconnect();
    await pool.end();
    await redis.quit();
  }
}

try {
  await main();
} catch (error) {
  console.error('脚本执行失败:', error);
  process.exitCode = 1;
}
