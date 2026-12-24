/**
 * 上线前数据检查：餐饮门店是否残留 usage=space 的营销商品
 *
 * 背景：餐饮门店的营销商品在「餐饮团购套餐模式」上线后应统一为
 * usage=scan_ordering，C 端目录与商家端接口均按门店业态 + usage 隔离；
 * 若存量数据仍为 usage=space，会从 C 端隐藏且商家端编辑被拒绝。
 *
 * 用法：
 *   node scripts/check-catering-marketing-usage.mjs
 *   pnpm marketing:check-catering-usage
 *
 * 输出每一条异常商品（门店 / 商品 / 状态），存在异常时退出码为 1，
 * 由业务确认后人工处理（下架 / 迁移 / 转为餐饮固定套餐），本脚本不写库。
 */
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';

const __dirname = dirname(fileURLToPath(import.meta.url));
loadEnvFile(resolve(__dirname, '../.env'));

const { Pool } = pg;
const databaseUrl = process.env.DATABASE_URL?.trim();
if (!databaseUrl) {
  throw new Error('缺少 DATABASE_URL，无法执行餐饮营销商品用途检查');
}

const pool = new Pool({ connectionString: databaseUrl });
const adapter = new PrismaPg(pool);
const prisma = new PrismaClient({ adapter });

async function main() {
  const rows = await prisma.marketingProduct.findMany({
    where: {
      usage: 'space',
      store: { businessMode: 'catering' },
    },
    select: {
      id: true,
      storeId: true,
      name: true,
      type: true,
      packageVersion: true,
      isActive: true,
      store: { select: { name: true } },
    },
    orderBy: [{ storeId: 'asc' }, { id: 'asc' }],
  });

  if (rows.length === 0) {
    console.log('✅ 未发现餐饮门店残留 usage=space 的营销商品。');
    return 0;
  }

  console.log(
    `❌ 发现 ${rows.length} 条餐饮门店残留 usage=space 的营销商品，需人工确认处置后再上线：`,
  );
  for (const row of rows) {
    console.log(
      `  - storeId=${row.storeId}（${row.store?.name ?? '未知门店'}） productId=${row.id} ` +
        `name=${row.name} type=${row.type} packageVersion=${row.packageVersion} isActive=${row.isActive}`,
    );
  }
  return 1;
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error('检查失败：', error);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
    await pool.end();
  });

function loadEnvFile(filePath) {
  try {
    const envContent = readFileSync(filePath, 'utf8');
    for (const line of envContent.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIndex = trimmed.indexOf('=');
      if (eqIndex < 0) continue;
      const key = trimmed.slice(0, eqIndex).trim();
      const value = trimmed
        .slice(eqIndex + 1)
        .trim()
        .replace(/^['"]|['"]$/g, '');
      if (!process.env[key]) {
        process.env[key] = value;
      }
    }
  } catch {
    // 忽略缺失 .env 的场景，后续按 DATABASE_URL 兜底报错
  }
}
