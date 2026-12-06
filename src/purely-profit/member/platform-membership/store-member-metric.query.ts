import type { PrismaExecutor as PlatformPrismaExecutor } from './platform-membership.types';

/**
 * 会员累计指标（`store_member_metrics`）的读写层。
 *
 * 为什么物化：会员列表与会员详情需要「累计充值次数 / 金额 / 最近一次」与
 * 「累计营业额」，原先每次快照重建都用 `groupBy` 聚合全部历史订单，
 * 扫描量随历史订单总量线性增长，而列表快照重建周期只有 8–20 秒。
 *
 * 一致性约束：
 * - 列表与详情读同一行，金额口径不会漂移；
 * - 微信充值订单只有一个写入漏斗（平台会员激活 `writeOrder`），
 *   后台设置等级只在 Pulse 管理端下单处产生，销售订单只有建单 / 删单两处变更，
 *   因此增量维护的入口是封闭且可枚举的。
 *
 * 迁移目录 `20261205140000_add_store_member_metrics` 内含一次性回填语句，
 * 需要纠偏时重跑该回填即可。
 */

/** 单条门店累计指标快照 */
export interface StoreMemberMetricSnapshot {
  storeId: number;
  rechargeCount: number;
  rechargedAmountFen: number;
  lastRechargedAt: Date | null;
  adminGrantCount: number;
  totalRevenueFen: number;
}

/** 指标读取字段（与 `Prisma.StoreMemberMetricSelect` 对齐） */
export const STORE_MEMBER_METRIC_SELECT = {
  storeId: true,
  rechargeCount: true,
  rechargedAmountFen: true,
  lastRechargedAt: true,
  adminGrantCount: true,
  totalRevenueFen: true,
} as const;

/** 把 Prisma 行（`totalRevenueFen` 为 BigInt）折算成可直出 DTO 的普通数值。 */
export function mapStoreMemberMetricRecord(record: {
  storeId: number;
  rechargeCount: number;
  rechargedAmountFen: number;
  lastRechargedAt: Date | null;
  adminGrantCount: number;
  totalRevenueFen: bigint | number;
}): StoreMemberMetricSnapshot {
  return {
    storeId: record.storeId,
    rechargeCount: record.rechargeCount,
    rechargedAmountFen: record.rechargedAmountFen,
    lastRechargedAt: record.lastRechargedAt,
    adminGrantCount: record.adminGrantCount,
    totalRevenueFen: Number(record.totalRevenueFen),
  };
}

/** 批量读取门店累计指标（未写入过的门店不会出现在结果里）。 */
export async function loadStoreMemberMetrics(
  prisma: PlatformPrismaExecutor,
  storeIds: number[],
): Promise<Map<number, StoreMemberMetricSnapshot>> {
  if (storeIds.length === 0) {
    return new Map();
  }

  const rows = await prisma.storeMemberMetric.findMany({
    where: { storeId: { in: storeIds } },
    select: STORE_MEMBER_METRIC_SELECT,
  });

  return new Map(
    rows.map((row) => [row.storeId, mapStoreMemberMetricRecord(row)]),
  );
}

/** 单店累计指标；没有写过指标的门店返回 null（调用方按 0 处理）。 */
export async function loadStoreMemberMetric(
  prisma: PlatformPrismaExecutor,
  storeId: number,
): Promise<StoreMemberMetricSnapshot | null> {
  const row = await prisma.storeMemberMetric.findUnique({
    where: { storeId },
    select: STORE_MEMBER_METRIC_SELECT,
  });

  return row ? mapStoreMemberMetricRecord(row) : null;
}

/**
 * 记一笔微信充值（订单由 pending 转为 paid 或直接以 paid 创建时调用）。
 *
 * 必须与订单状态流转在同一事务内执行：订单已 paid 而指标没加上，
 * 会员列表会永久少这一笔充值。
 */
export async function recordStoreWechatRecharge(
  tx: PlatformPrismaExecutor,
  params: { storeId: number; amountFen: number; paidAt: Date },
): Promise<void> {
  const { storeId, amountFen, paidAt } = params;

  await tx.storeMemberMetric.upsert({
    where: { storeId },
    create: {
      storeId,
      rechargeCount: 1,
      rechargedAmountFen: amountFen,
      lastRechargedAt: paidAt,
    },
    update: {
      rechargeCount: { increment: 1 },
      rechargedAmountFen: { increment: amountFen },
      // 同一门店可能先后补录多笔，取较晚的一笔作为「最近一次」
      lastRechargedAt: paidAt,
    },
  });
}

/** 记一笔后台设置会员等级（admin / gift 等非真实充值）的已支付订单。 */
export async function recordStoreAdminGrant(
  tx: PlatformPrismaExecutor,
  storeId: number,
): Promise<void> {
  await tx.storeMemberMetric.upsert({
    where: { storeId },
    create: { storeId, adminGrantCount: 1 },
    update: { adminGrantCount: { increment: 1 } },
  });
}

/**
 * 累计营业额增减（建单 +、删单 -）。
 *
 * 销售额在 `sale_orders` 中是不可变的（退款走独立表，不改 total_revenue），
 * 因此建单与删单两处即可覆盖全部变更。
 */
export async function addStoreMemberRevenue(
  tx: PlatformPrismaExecutor,
  params: { storeId: number; deltaFen: number },
): Promise<void> {
  const { storeId, deltaFen } = params;
  // 金额必须是有限整数分：脏数据（undefined / NaN）不做算术，避免把累计值写成异常
  if (!Number.isFinite(deltaFen) || deltaFen === 0) {
    return;
  }
  const delta = BigInt(Math.round(deltaFen));

  await tx.storeMemberMetric.upsert({
    where: { storeId },
    create: { storeId, totalRevenueFen: delta },
    update: { totalRevenueFen: { increment: delta } },
  });
}
