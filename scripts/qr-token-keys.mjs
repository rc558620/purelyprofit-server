#!/usr/bin/env node
/**
 * QR token 加密密钥运维脚本（空间码 / 桌码共用一套命令）。
 *
 * 背景：两类二维码的明文都只以 `token_ciphertext` 形式留存（供「重新下载 / 导出」
 * 重建二维码内容），明文列已删除。密钥换过而没保留旧值，历史二维码就再也出不了图
 * （扫码不受影响，走摘要），只能重新生成 token —— 已印刷物料立即作废。
 *
 * 用法：
 *   pnpm space:qr:keys                      # 只读审计空间码（有解不开的即退出码 1）
 *   pnpm scan:qr:keys                       # 只读审计桌码
 *   pnpm space:qr:keys --reencrypt          # dry-run：统计仍由旧密钥加密的行
 *   pnpm space:qr:keys --reencrypt --apply  # 用当前主密钥重写密文（token 不变，物料不受影响）
 *   pnpm space:qr:keys --rotate-broken --apply
 *                                           # 仅空间码：重新生成解不开的空间码（已印二维码失效）
 *
 * 桌码不提供 `--rotate-broken`：桌码是「版本 + active 唯一」的模型，轮换必须先作废
 * 当前 active 记录再插入新版本，必须走商家端「轮换二维码」接口（事务内完成）。
 *
 * 推荐的密钥轮换流程（不会让已印物料失效）：
 *   1. 新密钥写入主变量，旧密钥同时写入 `*_ENCRYPTION_KEY_PREVIOUS`；
 *   2. 执行 `pnpm space:qr:keys --reencrypt --apply` / `pnpm scan:qr:keys --reencrypt --apply`；
 *   3. 复跑审计确认「用旧密钥加密：0 / 无法解密：0」后，再删除 `_PREVIOUS`。
 *
 * 加密 / 解密与 `src/shared/space-qr-token-codec.utils.ts`、
 * `src/shared/scan-ordering-qr-token-codec.utils.ts` 保持同构：
 * AES-256-GCM，`iv.authTag.ciphertext`（base64url 拼接）。
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));

const isApply = process.argv.includes('--apply');
const wantsReencrypt = process.argv.includes('--reencrypt');
const wantsRotateBroken = process.argv.includes('--rotate-broken');
const wantsHelp =
  process.argv.includes('--help') || process.argv.includes('-h');

const PAGE_SIZE = 500;

/** 两类二维码的差异全部收在这里：模型、标识字段、密钥变量、JWT 派生前缀。 */
const PROFILES = {
  space: {
    label: '空间码',
    command: 'space:qr:keys',
    scopeNote: '全部记录',
    where: {},
    model: 'spaceQrCode',
    targetField: 'spaceId',
    currentEnv: 'SPACE_QR_TOKEN_ENCRYPTION_KEY',
    previousEnv: 'SPACE_QR_TOKEN_ENCRYPTION_KEY_PREVIOUS',
    jwtPrefix: 'space-qr-token:',
    rotateSupported: true,
    buildRotateData: (token, ciphertext) => ({
      tokenHash: createHash('sha256').update(token).digest('hex'),
      tokenPrefix: token.slice(0, 8),
      tokenCiphertext: ciphertext,
      rotatedAt: new Date(),
    }),
  },
  table: {
    label: '桌码',
    command: 'scan:qr:keys',
    scopeNote: '仅有效桌码（history 版本不再出图）',
    // 只审计 active：已作废的历史版本按设计留在旧密钥下，且不会再被重新下载
    where: { status: 'active' },
    model: 'scanOrderingTableQrCode',
    targetField: 'tableId',
    currentEnv: 'SCAN_ORDERING_QR_TOKEN_ENCRYPTION_KEY',
    previousEnv: 'SCAN_ORDERING_QR_TOKEN_ENCRYPTION_KEY_PREVIOUS',
    jwtPrefix: 'scan-ordering-qr-token:',
    rotateSupported: false,
    buildRotateData: null,
  },
};

function parseScope() {
  const raw = process.argv.find((arg) => arg.startsWith('--scope='));
  if (!raw) return PROFILES.space;
  const scope = raw.slice('--scope='.length);
  const profile = PROFILES[scope];
  if (!profile) {
    throw new Error(`未知的 --scope=${scope}，可选：space / table`);
  }
  return profile;
}

function loadEnvFile() {
  const envPath = resolve(__dirname, '..', '.env');
  if (!existsSync(envPath)) return;

  for (const line of readFileSync(envPath, 'utf-8').split('\n')) {
    const matched = line.match(/^\s*([A-Z0-9_]+)\s*=\s*["']?(.+?)["']?\s*$/);
    if (!matched) continue;
    const [, key, value] = matched;
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

/** 与服务端 `readExplicitKey` 同构：长度非法直接失败，避免用错密钥改写密文。 */
function readExplicitKey(envName) {
  const raw = process.env[envName]?.trim();
  if (!raw) return null;
  const key = Buffer.from(raw, 'base64');
  if (key.length !== 32) {
    throw new Error(`${envName} 必须为 32 字节 Base64 值`);
  }
  return key;
}

/** 与服务端 `deriveKeyFromJwtSecret` 同构（前缀按 profile 区分）。 */
function deriveKeyFromJwtSecret(jwtPrefix) {
  const jwtSecret = process.env.JWT_SECRET?.trim();
  if (!jwtSecret) return null;
  return createHash('sha256').update(`${jwtPrefix}${jwtSecret}`).digest();
}

/** 候选密钥（按优先级去重）：当前显式 → 上一代显式 → JWT_SECRET 派生。 */
function resolveKeyCandidates(profile) {
  const candidates = [];
  const push = (name, key) => {
    if (key) candidates.push({ name, key });
  };
  push(profile.currentEnv, readExplicitKey(profile.currentEnv));
  push(profile.previousEnv, readExplicitKey(profile.previousEnv));
  push('JWT_SECRET 派生', deriveKeyFromJwtSecret(profile.jwtPrefix));

  const seen = new Set();
  return candidates.filter((candidate) => {
    const fingerprint = candidate.key.toString('hex');
    if (seen.has(fingerprint)) return false;
    seen.add(fingerprint);
    return true;
  });
}

function encryptToken(token, key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(token, 'utf8'),
    cipher.final(),
  ]);
  return [iv, cipher.getAuthTag(), ciphertext]
    .map((part) => part.toString('base64url'))
    .join('.');
}

function decryptToken(ciphertext, key) {
  const [encodedIv, encodedAuthTag, encodedToken, ...extraParts] =
    ciphertext.split('.');
  if (!encodedIv || !encodedAuthTag || !encodedToken || extraParts.length > 0) {
    return null;
  }

  try {
    const decipher = createDecipheriv(
      'aes-256-gcm',
      key,
      Buffer.from(encodedIv, 'base64url'),
    );
    decipher.setAuthTag(Buffer.from(encodedAuthTag, 'base64url'));
    return Buffer.concat([
      decipher.update(Buffer.from(encodedToken, 'base64url')),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    return null;
  }
}

/** 分页读全表：审计要给出确定结论，不能只看前 500 条。 */
async function loadCiphertextRows(prisma, profile) {
  const rows = [];
  let cursor = null;

  for (;;) {
    const page = await prisma[profile.model].findMany({
      where: { tokenCiphertext: { not: null }, ...profile.where },
      select: {
        id: true,
        tokenHash: true,
        tokenCiphertext: true,
        [profile.targetField]: true,
      },
      orderBy: { id: 'asc' },
      take: PAGE_SIZE,
      ...(cursor === null ? {} : { cursor: { id: cursor }, skip: 1 }),
    });
    rows.push(...page);
    if (page.length < PAGE_SIZE) return rows;
    cursor = page[page.length - 1].id;
  }
}

function decryptWithAny(ciphertext, candidates) {
  for (const candidate of candidates) {
    const token = decryptToken(ciphertext, candidate.key);
    if (token !== null) return { token, keyName: candidate.name };
  }
  return null;
}

/** 按「解不开 / 用旧密钥加密 / 已是主密钥加密」三分类。 */
function classifyRows(rows, candidates) {
  const primaryKeyName = candidates[0].name;
  const broken = [];
  const stale = [];
  const healthy = [];

  for (const row of rows) {
    const hit = decryptWithAny(row.tokenCiphertext, candidates);
    if (!hit) {
      broken.push(row);
      continue;
    }
    if (hit.keyName === primaryKeyName) {
      healthy.push(row);
      continue;
    }
    stale.push({ ...row, token: hit.token, keyName: hit.keyName });
  }

  return { primaryKeyName, broken, stale, healthy };
}

/** 用主密钥重写密文：token 与 tokenHash 都不变，已印物料保持有效。 */
async function reencryptRows(prisma, profile, rows, primaryKey, apply) {
  let updated = 0;
  for (const row of rows) {
    if (!apply) continue;
    await prisma[profile.model].update({
      where: { id: row.id },
      data: { tokenCiphertext: encryptToken(row.token, primaryKey) },
    });
    updated += 1;
  }
  return updated;
}

/** 重新生成 token：旧二维码立即失效，是「旧密钥确实丢了」时唯一的出路。 */
async function rotateBrokenRows(prisma, profile, rows, primaryKey, apply) {
  let updated = 0;
  for (const row of rows) {
    if (!apply) continue;
    const token = randomUUID();
    await prisma[profile.model].update({
      where: { id: row.id },
      data: profile.buildRotateData(token, encryptToken(token, primaryKey)),
    });
    updated += 1;
  }
  return updated;
}

function printHelp() {
  console.log(`QR token 加密密钥运维

  pnpm space:qr:keys                       只读审计空间码（有解不开的即退出码 1）
  pnpm scan:qr:keys                        只读审计桌码
  pnpm space:qr:keys --reencrypt           统计仍由旧密钥加密的行（dry-run）
  pnpm scan:qr:keys --reencrypt --apply    用当前主密钥重写密文（token 不变，已印物料不受影响）
  pnpm space:qr:keys --rotate-broken --apply
                                           重新生成解不开的空间码（已印二维码失效）
  桌码轮换请走商家端「轮换二维码」接口（版本 / active 唯一约束由业务事务维护）`);
}

async function main() {
  loadEnvFile();

  if (wantsHelp) {
    printHelp();
    return;
  }
  if (wantsReencrypt && wantsRotateBroken) {
    throw new Error('--reencrypt 与 --rotate-broken 不能同时使用');
  }
  if (!process.env.DATABASE_URL) {
    throw new Error('无法找到 DATABASE_URL 环境变量');
  }

  const profile = parseScope();
  if (wantsRotateBroken && !profile.rotateSupported) {
    throw new Error(
      `${profile.label}不支持 --rotate-broken：请改用商家端「轮换二维码」接口` +
        '（轮换需在同一事务内作废旧版本并写入新版本）',
    );
  }

  const candidates = resolveKeyCandidates(profile);
  if (candidates.length === 0) {
    throw new Error(
      `没有可用密钥：请配置 ${profile.currentEnv}（32 字节 Base64）或 JWT_SECRET`,
    );
  }

  // Prisma 7 的 datasource 不写 url，必须显式传驱动适配器
  const { PrismaClient } = await import('@prisma/client');
  const { PrismaPg } = await import('@prisma/adapter-pg');
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });

  try {
    const rows = await loadCiphertextRows(prisma, profile);
    const { primaryKeyName, broken, stale, healthy } = classifyRows(
      rows,
      candidates,
    );
    const primaryKey = candidates[0].key;

    console.log(`${profile.label} token 密钥审计`);
    console.log(`  模式：${isApply ? '--apply（写库）' : 'dry-run（不写库）'}`);
    console.log(`  主密钥：${primaryKeyName}`);
    console.log(`  密文总数（${profile.scopeNote}）：${rows.length}`);
    console.log(`  可正常解密：${healthy.length}`);
    console.log(`  用旧密钥加密：${stale.length}`);
    console.log(`  无法解密：${broken.length}`);
    if (stale.length > 0) {
      console.log(
        `  旧密钥来源：${[...new Set(stale.map((row) => row.keyName))].join(', ')}`,
      );
    }
    if (broken.length > 0) {
      const affectedTargets = [
        ...new Set(broken.map((row) => row[profile.targetField])),
      ];
      console.log(
        `  受影响 ${profile.targetField}: ${affectedTargets.slice(0, 20).join(', ')}`,
      );
    }
    console.log('');

    if (wantsReencrypt) {
      const updated = await reencryptRows(
        prisma,
        profile,
        stale,
        primaryKey,
        isApply,
      );
      if (stale.length === 0) {
        console.log(`✅ 没有仍由旧密钥加密的${profile.label}。`);
      } else if (isApply) {
        console.log(
          `✅ 已用主密钥重写 ${updated} 条密文（token 未变，已印物料仍可扫）。`,
        );
      } else {
        console.log(
          `  dry-run 未写库。确认后执行：pnpm ${profile.command} --reencrypt --apply（将重写 ${stale.length} 条）`,
        );
      }
    }

    if (wantsRotateBroken) {
      if (broken.length === 0) {
        console.log(`✅ 没有无法解密的${profile.label}。`);
      } else if (isApply) {
        const updated = await rotateBrokenRows(
          prisma,
          profile,
          broken,
          primaryKey,
          isApply,
        );
        console.log(
          `⚠️ 已重新生成 ${updated} 条${profile.label}，此前打印的二维码立即失效，需重新下载打印。`,
        );
      } else {
        console.log(
          `  dry-run 未写库。确认后执行：pnpm space:qr:keys --rotate-broken --apply（将轮换 ${broken.length} 条）`,
        );
      }
    }

    if (!wantsReencrypt && !wantsRotateBroken) {
      if (broken.length === 0 && stale.length === 0) {
        console.log(`✅ 全部${profile.label}密文均可由当前密钥解密。`);
      } else {
        console.log('  处理建议：');
        if (stale.length > 0) {
          console.log(
            `    旧密钥仍可用 → pnpm ${profile.command} --reencrypt --apply 改写到主密钥`,
          );
        }
        if (broken.length > 0) {
          console.log(
            `    密钥已丢 → 找回旧值填 ${profile.previousEnv}（首选，物料不失效）`,
          );
          console.log(
            profile.rotateSupported
              ? '               或 pnpm space:qr:keys --rotate-broken --apply（已印二维码作废）'
              : '               或商家端「轮换二维码」（已印二维码作废）',
          );
        }
      }
    }

    // 退出码用于 cron / CI 告警：本次执行后仍有密文不在主密钥上，说明尚未收敛
    const remainingBroken = wantsRotateBroken && isApply ? 0 : broken.length;
    const remainingStale = wantsReencrypt && isApply ? 0 : stale.length;
    if (remainingBroken + remainingStale > 0) {
      process.exitCode = 1;
    }
  } finally {
    await prisma.$disconnect();
    await pool.end();
  }
}

main().catch((error) => {
  console.error(`❌ 执行失败：${error.message}`);
  process.exit(1);
});
