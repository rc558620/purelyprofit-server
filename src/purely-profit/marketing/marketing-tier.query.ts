// 会员等级阈值纯解析与事务内合并查询（供营销消费联动在空间结算事务内减少往返）
import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import {
  cloneDefaultMarketingMemberLevelSettings,
  extractTierThresholdsFromSettings,
} from './marketing.utils';

type TierThresholdQueryRunner = PrismaService | Prisma.TransactionClient;

/** 会员等级 levels JSON → gold/diamond 阈值（与 queryCustomerTierThresholds 同一解析口径） */
export function extractCustomerTierThresholdsFromLevels(levelsJson: unknown): {
  gold: number;
  diamond: number;
} {
  const defaults = cloneDefaultMarketingMemberLevelSettings();
  const rawLevels =
    levelsJson &&
    typeof levelsJson === 'object' &&
    Array.isArray((levelsJson as Record<string, unknown>).levels)
      ? ((levelsJson as Record<string, unknown>).levels as Array<
          Record<string, unknown>
        >)
      : null;

  const levels = rawLevels
    ? defaults.levels.map((def) => {
        const match = rawLevels.find((l) => l.id === def.id);
        return {
          ...def,
          ...(match && typeof match.spendThreshold === 'number'
            ? { spendThreshold: match.spendThreshold as number }
            : {}),
        };
      })
    : defaults.levels;

  return extractTierThresholdsFromSettings(levels);
}

/**
 * 单条 SQL 同时读回「消费流水实时 SUM(amount)（分）」与「门店等级阈值配置」：
 * 替代原先 marketingConsumption.aggregate + queryCustomerTierThresholds 两次串行往返。
 * tier 仍以 marketing_consumptions 实时聚合为基准（不读 customer.totalSpent 物化字段），口径不变。
 */
export async function queryCustomerSpendSumAndTierThresholds(
  prisma: TierThresholdQueryRunner,
  customerId: number,
  storeId: number,
): Promise<{
  totalAmountCents: number;
  thresholds: { gold: number; diamond: number };
}> {
  const rows = await prisma.$queryRaw<
    Array<{
      totalAmount: bigint | number | string | null;
      levels: Prisma.JsonValue | null;
    }>
  >`
    SELECT
      (
        SELECT COALESCE(SUM(amount), 0)::bigint
        FROM marketing_consumptions
        WHERE customer_id = ${customerId}
      ) AS "totalAmount",
      (
        SELECT levels
        FROM marketing_member_level_settings
        WHERE store_id = ${storeId}
        LIMIT 1
      ) AS "levels"
  `;
  return {
    totalAmountCents: Number(rows[0]?.totalAmount ?? 0),
    thresholds: extractCustomerTierThresholdsFromLevels(
      rows[0]?.levels ?? null,
    ),
  };
}
