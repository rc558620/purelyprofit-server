/**
 * 新客额度存量余额清零脚本
 *
 * 用途：功能下线（`NEW_CUSTOMER_QUOTA_ENABLED=false`）后，把所有门店尚未消耗的
 *       新客额度余额归零，并为每家产生一条 `clear` 流水，保证「余额 + 流水」自洽。
 *
 * 背景：
 *   新客额度按微信 getPhoneNumber 成本（0.03 元/位）向商家计费。下线后额度既不能
 *   继续消耗也没有充值入口，余额挂在 `store_membership_profiles.new_customer_quota`
 *   上会长期悬空；统一清零让账面干净，且每笔清零都有流水可追溯。
 *
 * ⚠️ 不可逆：余额归零后不会自动恢复，回滚必须从备份或 `clear` 流水人工回补。
 *
 * 执行方式：
 *   # 1. 先做 dry-run（默认，只统计不写入）
 *   npx ts-node prisma/scripts/clear-new-customer-quota.ts
 *   # 2. 确认统计无误后再真正执行
 *   npx ts-node prisma/scripts/clear-new-customer-quota.ts --apply
 *
 * 执行顺序要求：
 *   1. 先让开关生效并上线、观察无异常（否则在途扣减会把余额重新写回非 0）；
 *   2. **排空存量充值单**（本脚本会强制检查，见下方「前置门槛」）；
 *   3. 备份后执行本脚本；
 *   4. 清零后复核余额与迟到入账（本脚本会输出复核结果）。
 *
 * 【前置门槛 · 必须满足才能 --apply】
 *   关闭开关只能拦住**新建**充值单；`settleByOrderNo()` 是**刻意保留**的
 *   （已付款必须能入账，否则商家付了钱没额度）。因此存量支付单仍可能在清零后
 *   通过「微信回调」或「对账补偿」再次 `writeRecharge` 把余额加回来。
 *   本脚本在 `--apply` 前会强制核对两类风险单，任一非空即**拒绝执行**：
 *     a) `status = 'pending'` 的 new_customer_quota 支付单（可能被回调置为 paid）；
 *     b) `status = 'paid'` 但**没有对应 recharge 流水**的支付单（已付款未入账，
 *        会被对账补偿补入账）。
 *   处理办法：等 pending 单过期（`expiresAt`）被惰性置为 closed，
 *   并先把对账补偿跑完，让 paid 单全部完成入账；确认无风险后再重跑本脚本。
 *   确认风险可控且仍要强行清零时，才显式加 `--force`（会在输出里留痕）。
 *
 * 【清零后复核】
 *   `--apply` 结束后会输出：仍存在余额的门店数（应为 0）、
 *   清零开始后新增的 recharge 流水数（迟到入账，应为 0）。
 *   任一不为 0 都说明有时序问题，必须人工介入处理，不能当作已完成。
 *
 * 执行前必须备份（至少这三张表的相关数据）：
 *   pg_dump -t store_membership_profiles -t store_new_customer_quota_logs \
 *           -t store_new_customer_quota_consumes "$DATABASE_URL" > quota-backup.sql
 *
 * 安全措施：
 *   - 默认 dry-run，仅统计不写入；必须显式传 `--apply` 才落库
 *   - `--apply` 前强制核对存量充值单风险（见「前置门槛」），除非显式 `--force`
 *   - 逐店独立事务 + `SELECT ... FOR UPDATE` 行锁，避免与并发写入互相覆盖
 *   - 幂等：余额已为 0 直接跳过，重复执行不会产生重复流水
 *   - 分批游标读取（每批 100 家），禁止单事务全表
 *   - **不动** `new_customer_quota_consumed`（历史累计已服务新客）
 *   - **不删** `store_new_customer_quota_consumes` 任何记录（历史新客标记）
 */

import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';

/** 每批处理的门店数：控制单次查询与事务规模 */
const BATCH_SIZE = 100;

/** 清零流水文案：与运营口径一致，便于后续对账识别 */
const CLEAR_DESCRIPTION = '新客额度功能下线，余额清零';

// Prisma 7 的 datasource 不写 url（见 prisma/schema.prisma），必须显式传驱动适配器
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });

/** 是否真正落库：默认 dry-run */
const applyMode = process.argv.includes('--apply');

/** 是否跳过存量充值单风险核对（风险可控且仍要强行清零时使用，会在输出留痕） */
const forceMode = process.argv.includes('--force');

interface StoreQuotaRow {
  storeId: number;
  remaining: number;
}

interface RiskyRechargeOrder {
  orderNo: string;
  storeId: number;
  status: string;
  amountFen: number;
}

/**
 * 存量充值单风险核对：清零后仍可能再次增加余额的两类支付单。
 *
 * - pending：可能被微信回调置为 paid 后入账；
 * - paid 但无 recharge 流水：已付款未入账，会被对账补偿补入账。
 *
 * ⚠️ 刻意**不**因为清零而关闭回调：那会让「已付款必须能入账」失效。
 * 正确做法是等这两类单归零后再清零。
 */
async function findRiskyRechargeOrders(): Promise<{
  pending: RiskyRechargeOrder[];
  paidNotSettled: RiskyRechargeOrder[];
}> {
  const pending = await prisma.$queryRaw<RiskyRechargeOrder[]>`
    SELECT order_no AS "orderNo", store_id AS "storeId", status, amount_fen AS "amountFen"
    FROM platform_payment_orders
    WHERE biz_type = 'new_customer_quota'
      AND status = 'pending'
    ORDER BY created_at ASC
  `;

  // writeRecharge 的幂等靠 (store_id, order_id) 唯一约束，order_id 只在 recharge 时有值
  const paidNotSettled = await prisma.$queryRaw<RiskyRechargeOrder[]>`
    SELECT p.order_no AS "orderNo", p.store_id AS "storeId", p.status, p.amount_fen AS "amountFen"
    FROM platform_payment_orders AS p
    LEFT JOIN store_new_customer_quota_logs AS l
      ON l.store_id = p.store_id
      AND l.order_id = p.order_no
      AND l.type = 'recharge'
    WHERE p.biz_type = 'new_customer_quota'
      AND p.status = 'paid'
      AND l.id IS NULL
    ORDER BY p.created_at ASC
  `;

  return { pending, paidNotSettled };
}

/** 清零后复核：仍存在余额的门店数 + 清零开始后新增的 recharge 流水数 */
async function verifyAfterClear(startedAt: Date): Promise<{
  storesWithBalance: number;
  lateRechargeLogs: number;
}> {
  const [balanceRows, lateRows] = await Promise.all([
    prisma.$queryRaw<Array<{ cnt: number }>>`
      SELECT COUNT(*)::int AS cnt
      FROM store_membership_profiles
      WHERE new_customer_quota > 0
    `,
    prisma.$queryRaw<Array<{ cnt: number }>>`
      SELECT COUNT(*)::int AS cnt
      FROM store_new_customer_quota_logs
      WHERE type = 'recharge'
        AND created_at > ${startedAt}
    `,
  ]);

  return {
    storesWithBalance: Number(balanceRows[0]?.cnt ?? 0),
    lateRechargeLogs: Number(lateRows[0]?.cnt ?? 0),
  };
}

/** 游标读取下一批「余额 > 0」的门店 */
async function fetchBatch(cursorStoreId: number): Promise<StoreQuotaRow[]> {
  const rows = await prisma.$queryRaw<
    Array<{ storeId: number; remaining: number }>
  >`
    SELECT store_id AS "storeId", new_customer_quota AS "remaining"
    FROM store_membership_profiles
    WHERE new_customer_quota > 0
      AND store_id > ${cursorStoreId}
    ORDER BY store_id ASC
    LIMIT ${BATCH_SIZE}
  `;

  return rows.map((row) => ({
    storeId: Number(row.storeId),
    remaining: Number(row.remaining),
  }));
}

/**
 * 清零单家门店：独立事务 + 行锁。
 *
 * @returns 实际清零的额度；0 表示余额已为 0（跳过，不写流水）
 */
async function clearStoreQuota(storeId: number): Promise<number> {
  return prisma.$transaction(async (tx) => {
    // 必须先加行锁再读：否则与并发写入（清零脚本重复执行 / 遗留的调额）会互相覆盖
    const locked = await tx.$queryRaw<Array<{ remaining: number }>>`
      SELECT new_customer_quota AS remaining
      FROM store_membership_profiles
      WHERE store_id = ${storeId}
      FOR UPDATE
    `;

    const remaining = Number(locked[0]?.remaining ?? 0);
    if (remaining <= 0) return 0;

    await tx.storeMembershipProfile.update({
      where: { storeId },
      data: { newCustomerQuota: 0 },
    });

    await tx.storeNewCustomerQuotaLog.create({
      data: {
        storeId,
        type: 'clear',
        changeAmount: -remaining,
        balanceAfter: 0,
        description: CLEAR_DESCRIPTION,
      },
    });

    return remaining;
  });
}

async function main(): Promise<void> {
  console.log(
    applyMode
      ? '⚠️  apply 模式：将真正清零余额并写入 clear 流水'
      : '🔍 dry-run 模式：仅统计，不写入数据库（确认无误后加 --apply 重跑）',
  );
  if (applyMode && forceMode) {
    console.log('⚠️  已指定 --force：跳过存量充值单风险核对，强行清零');
  }

  // ── 前置门槛：存量充值单必须已排空 ──────────────────────────────────
  // 关闭开关只能拦新建单；settleByOrderNo 是刻意保留的（已付款必须能入账），
  // 因此 pending / paid 未入账的单会在清零后把余额重新加回来。
  const risky = await findRiskyRechargeOrders();
  const riskyTotal = risky.pending.length + risky.paidNotSettled.length;

  console.log('──────────── 前置门槛：存量充值单 ────────────');
  console.log(`pending 支付单（可能被回调置 paid）：${risky.pending.length}`);
  console.log(
    `paid 但未入账（会被对账补偿补入账）：${risky.paidNotSettled.length}`,
  );

  if (riskyTotal > 0) {
    for (const order of risky.pending.slice(0, 20)) {
      console.log(
        `  [pending] ${order.orderNo} store=${order.storeId} amountFen=${order.amountFen}`,
      );
    }
    for (const order of risky.paidNotSettled.slice(0, 20)) {
      console.log(
        `  [paid 未入账] ${order.orderNo} store=${order.storeId} amountFen=${order.amountFen}`,
      );
    }
    if (riskyTotal > 40) {
      console.log(`  …… 共 ${riskyTotal} 条，仅列出前 40 条`);
    }

    if (!applyMode) {
      console.log(
        '⚠️  存在风险单：此时执行 --apply 会被拒绝；请先等 pending 单过期关闭、',
      );
      console.log('    并把对账补偿跑完让 paid 单全部入账，再重跑本脚本核对。');
    } else if (!forceMode) {
      throw new Error(
        `存在 ${riskyTotal} 条存量充值单风险（pending ${risky.pending.length} / paid 未入账 ${risky.paidNotSettled.length}），` +
          '清零后它们仍可能通过回调或对账补偿重新增加余额。' +
          '请先排空后重跑；确认风险可控且仍要强行清零时，显式加 --force。',
      );
    }
  } else {
    console.log('✅ 无存量充值单风险，可以清零');
  }

  // 记录清零开始时间：用于清零后识别「迟到入账」的 recharge 流水
  const startedAt = new Date();

  let cursorStoreId = 0;
  let scannedStores = 0;
  let clearedStores = 0;
  let clearedQuota = 0;
  let skippedStores = 0;

  // 游标循环：每批独立读取，避免长事务与内存堆积
  for (;;) {
    const batch = await fetchBatch(cursorStoreId);
    if (batch.length === 0) break;

    for (const row of batch) {
      scannedStores += 1;
      cursorStoreId = row.storeId;

      if (!applyMode) {
        clearedStores += 1;
        clearedQuota += row.remaining;
        console.log(
          `[dry-run] store ${row.storeId} 将清零 ${row.remaining} 位新客`,
        );
        continue;
      }

      const cleared = await clearStoreQuota(row.storeId);
      if (cleared <= 0) {
        // 读取与加锁之间余额已被别的进程归零：幂等跳过，不写噪音流水
        skippedStores += 1;
        continue;
      }

      clearedStores += 1;
      clearedQuota += cleared;
      console.log(`[apply] store ${row.storeId} 已清零 ${cleared} 位新客`);
    }
  }

  console.log('──────────── 汇总 ────────────');
  console.log(`扫描门店数：${scannedStores}`);
  console.log(`清零门店数：${clearedStores}`);
  console.log(`清零额度合计：${clearedQuota} 位新客`);
  console.log(`跳过门店数（余额已为 0）：${skippedStores}`);
  console.log(`模式：${applyMode ? 'apply（已落库）' : 'dry-run（未落库）'}`);

  // ── 清零后复核：只在 apply 模式有意义 ────────────────────────────────
  if (applyMode) {
    const verify = await verifyAfterClear(startedAt);
    console.log('──────────── 清零后复核 ────────────');
    console.log(`仍存在余额的门店数（应为 0）：${verify.storesWithBalance}`);
    console.log(
      `清零开始后新增 recharge 流水数（迟到入账，应为 0）：${verify.lateRechargeLogs}`,
    );

    if (verify.storesWithBalance > 0 || verify.lateRechargeLogs > 0) {
      throw new Error(
        `清零后复核未通过：仍存在余额门店 ${verify.storesWithBalance} 家、` +
          `迟到 recharge 流水 ${verify.lateRechargeLogs} 条。` +
          '说明清零期间或之后仍有入账发生，必须人工介入核对，不能视为已完成。',
      );
    }
    console.log('✅ 清零后复核通过');
  }
}

main()
  .catch((error: unknown) => {
    console.error('清零脚本执行失败：', error);
    process.exitCode = 1;
  })
  .finally(() => {
    void prisma.$disconnect();
    void pool.end();
  });
