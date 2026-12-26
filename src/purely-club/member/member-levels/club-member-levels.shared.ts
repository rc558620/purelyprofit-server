import Decimal from 'decimal.js';
import type { MarketingMemberLevelConfigValue } from '../../../purely-profit/marketing/marketing.utils';
import { safeParseLevels } from '../../../purely-profit/marketing/schemas/member-level-settings.schema';
import type {
  ClubMemberHeldLevelValue,
  ClubMemberLevelValue,
} from '../dto/club-member-account.dto';

export type ClubMemberLevelSettingRecord = {
  levels: unknown;
};

export interface ClubMemberLevelResolution {
  heldLevel: ClubMemberHeldLevelValue;
  heldLevelLabel: string;
  heldLevelVisible: boolean;
  currentLevelConfig: import('../dto/club-member-account.dto').ClubMemberLevelConfigDto;
  visibleLevelConfigs: import('../dto/club-member-account.dto').ClubMemberLevelConfigDto[];
}

export const CLUB_MEMBER_HELD_LEVEL_LABEL_MAP: Record<
  ClubMemberHeldLevelValue,
  string
> = {
  regular: '普通会员',
  gold: '黄金会员',
  platinum: '铂金会员',
  diamond: '钻石会员',
};

export const CLUB_MEMBER_LEVEL_META: Record<
  ClubMemberLevelValue,
  {
    color: string;
    bgColor: string;
    extraBenefits: string[];
  }
> = {
  regular: {
    color: '#8c8c8c',
    bgColor: '#f5f5f5',
    extraBenefits: ['充值即可升级享会员折扣'],
  },
  gold: {
    color: '#b7862f',
    bgColor: '#fbf3df',
    extraBenefits: ['优先预约通道', '会员成长专属提醒'],
  },
  platinum: {
    color: '#9f67d4',
    bgColor: '#f3efff',
    extraBenefits: ['热门时段优先预约', '专属会员活动通知'],
  },
  diamond: {
    color: '#6fa8ff',
    bgColor: '#ecf4ff',
    extraBenefits: ['高峰时段优先保障', '专属会员福利提醒'],
  },
};

/* ──────────────── 纯计算 / 格式化工具函数 ──────────────── */

export function normalizeRate(rate: number): number {
  return new Decimal(rate).toDecimalPlaces(2).toNumber();
}

export function formatDiscountLabel(discountRate: number): string {
  const discount = new Decimal(discountRate).mul(10).toDecimalPlaces(1);
  const normalized = discount.isInteger()
    ? discount.toFixed(0)
    : discount.toFixed(1);
  return `${normalized}折会员专属价`;
}

export function formatDiscountShortText(discountRate: number): string {
  const discount = new Decimal(discountRate).mul(10).toDecimalPlaces(1);
  const normalized = discount.isInteger()
    ? discount.toFixed(0)
    : discount.toFixed(1);
  return `${normalized}折`;
}

export function formatAmount(amount: number): string {
  const decimal = new Decimal(amount).toDecimalPlaces(2);
  return decimal.isInteger() ? decimal.toFixed(0) : decimal.toFixed(2);
}

export function calculateAmountToNextLevel(
  totalConsume: number,
  nextRequiredConsume: number,
): number {
  return Decimal.max(0, new Decimal(nextRequiredConsume).minus(totalConsume))
    .toDecimalPlaces(2)
    .toNumber();
}

export function calculateProgressPct(
  totalConsume: number,
  currentRequiredConsume: number,
  nextRequiredConsume: number,
): number {
  const span = new Decimal(nextRequiredConsume).minus(currentRequiredConsume);
  if (span.lte(0)) {
    // 门槛相同的相邻等级（如 regular → 「充值即享」的 gold，两者门槛均为 0）：
    // 尚未产生任何消费时进度应为 0，否则未充值用户会看到满格进度条。
    return totalConsume > 0 && totalConsume >= nextRequiredConsume ? 100 : 0;
  }

  return Decimal.min(
    100,
    Decimal.max(
      0,
      new Decimal(totalConsume)
        .minus(currentRequiredConsume)
        .div(span)
        .mul(100)
        .toDecimalPlaces(2),
    ),
  ).toNumber();
}

/* ──────────────── 当前等级判定（纯函数，C 端与 Pulse 运营统计共用） ──────────────── */

/**
 * 生效等级配置（按库内配置顺序）。
 *
 * 停用等级不参与当前等级判定；gold（充值即享等级）恒生效。
 */
export function listActiveLevelSettings(
  levelSettings: readonly MarketingMemberLevelConfigValue[],
): MarketingMemberLevelConfigValue[] {
  return levelSettings.filter(
    (levelSetting) => levelSetting.enabled || levelSetting.id === 'gold',
  );
}

/**
 * 从生效等级列表中按配置顺序倒序取第一个门槛达标的项。
 *
 * 累计充值为 0（或负数）时视为未达标，保证未充值会员不会因「充值即享」的
 * 0 元门槛被判成黄金会员。
 */
export function pickMatchedClubLevelConfig<
  T extends { requiredConsume: number },
>(totalConsume: number, activeLevels: readonly T[]): T | undefined {
  if (totalConsume <= 0) {
    return undefined;
  }

  return [...activeLevels]
    .reverse()
    .find((level) => totalConsume >= level.requiredConsume);
}

/**
 * 按 C 端口径解析会员当前等级（累计充值口径）。
 *
 * 与 ClubMemberLevelsService.findCurrentLevelConfig 同源：
 * - 累计充值 `totalConsume` <= 0 → regular（普通会员，不享受等级折扣）；
 * - 否则按配置顺序倒序取第一个门槛达标的等级（门槛单位为元）；
 * - 全部未命中时回落首个生效等级。
 *
 * Pulse 会员运营统计（等级分布）必须走同一函数，避免与 C 端展示等级漂移。
 */
export function resolveCurrentClubLevel(
  totalConsume: number,
  levelSettings: readonly MarketingMemberLevelConfigValue[],
): ClubMemberHeldLevelValue {
  const activeLevels = listActiveLevelSettings(levelSettings);
  if (totalConsume <= 0) {
    return 'regular';
  }

  const matched = pickMatchedClubLevelConfig(
    totalConsume,
    activeLevels.map((levelSetting) => ({
      level: levelSetting.id,
      requiredConsume: levelSetting.spendThreshold,
    })),
  );

  return matched?.level ?? activeLevels[0]?.id ?? 'gold';
}

/* ──────────────── 等级配置归一化（纯函数，供 service 读写共用） ──────────────── */

/**
 * 把 `marketing_member_level_settings.levels` 归一化成稳定的等级配置数组。
 *
 * 口径：以默认配置的等级集合与顺序为骨架，用库里的同 id 配置覆盖；
 * 库里缺失或单条非法的等级回落到默认值。Zod 整体解析失败时退化为手写归一化，
 * 保证历史脏数据不会让整个等级体系不可用。
 *
 * 纯函数、无 this 依赖，因此从 service 外移（3-B-2 附带，便于缓存值与实时读取
 * 走同一份实现，避免两处口径漂移）。
 */
export function normalizeMemberLevels(
  settings: ClubMemberLevelSettingRecord | null,
  fallbackLevels: MarketingMemberLevelConfigValue[],
): MarketingMemberLevelConfigValue[] {
  // 优先使用 Zod schema 解析
  if (settings?.levels) {
    const parsedLevels = safeParseLevels(settings.levels);
    if (parsedLevels.length > 0) {
      return fallbackLevels.map((fallbackLevel) => {
        const matched = parsedLevels.find(
          (item) => item.id === fallbackLevel.id,
        );
        return matched
          ? {
              ...fallbackLevel,
              ...matched,
              id: fallbackLevel.id,
            }
          : { ...fallbackLevel };
      });
    }
  }

  // Zod 解析失败，回退到手写归一化
  const rawLevels = Array.isArray(settings?.levels) ? settings.levels : [];

  return fallbackLevels.map((fallbackLevel) => {
    const found = rawLevels.find(
      (item) =>
        !!item &&
        typeof item === 'object' &&
        !Array.isArray(item) &&
        (item as Record<string, unknown>).id === fallbackLevel.id,
    );
    const matched =
      found && typeof found === 'object' && !Array.isArray(found)
        ? (found as Record<string, unknown>)
        : undefined;

    const discountRate =
      typeof matched?.discountRate === 'number'
        ? matched.discountRate
        : fallbackLevel.discountRate;

    return {
      id: fallbackLevel.id,
      name:
        typeof matched?.name === 'string' && matched.name.trim().length > 0
          ? matched.name.trim()
          : fallbackLevel.name,
      discountRate,
      discountRatePct:
        typeof matched?.discountRatePct === 'number'
          ? matched.discountRatePct
          : Math.round(discountRate * 100),
      spendThreshold:
        typeof matched?.spendThreshold === 'number'
          ? Math.max(0, Math.round(matched.spendThreshold))
          : fallbackLevel.spendThreshold,
      description:
        typeof matched?.description === 'string' &&
        matched.description.trim().length > 0
          ? matched.description.trim()
          : fallbackLevel.description,
      enabled:
        typeof matched?.enabled === 'boolean'
          ? matched.enabled
          : fallbackLevel.enabled,
      updatedAt:
        typeof matched?.updatedAt === 'number'
          ? matched.updatedAt
          : fallbackLevel.updatedAt,
    };
  });
}
