// ─── 营销中心工具函数 & 类型（纯函数，无副作用）────────────────────────
//
// 这里存放的是不含装饰器的共享类型和工具函数，供 service / mapper 直接 import，
// 避免把 dto class 当作 service 内部共享类型中心（参见后端踩坑记录 坑9）。

// 会员等级配置已抽离到 marketing-member-level.config.ts，此处 re-export 保持向后兼容
export {
  MARKETING_MEMBER_LEVEL_ID_VALUES,
  DEFAULT_MARKETING_MEMBER_LEVEL_SETTINGS,
  getReadOnlyDefaultMarketingMemberLevelSettings,
  cloneDefaultMarketingMemberLevelSettings,
} from './marketing-member-level.config';
export type {
  MarketingMemberLevelIdValue,
  MarketingMemberLevelConfigValue,
  MarketingPointsRatioConfigValue,
  MarketingMemberLevelSettingsValue,
} from './marketing-member-level.config';

import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Money } from '../../shared/money.utils';
import { PROMOTION_TYPE_CONFLICT_MESSAGE } from './marketing.enums';
import type {
  MarketingCustomerStatus,
  MarketingCustomerTierValue,
  MarketingPointsChangeTypeValue,
  MarketingProductSortValue,
  MarketingPromotionStatus,
} from './marketing.enums';

// 枚举值常量与字面量类型已抽离到 marketing.enums.ts，此处 re-export 保持向后兼容
export * from './marketing.enums';

// ─── 分页 ─────────────────────────────────────────────────────────────

export interface MarketingPaginationMeta {
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

export interface MarketingResolvedPagination {
  page: number;
  skip: number;
  take: number;
}

/**
 * 营销域列表分页的单次最大条数（上限钳制，非默认页大小）。
 *
 * 由 100 放宽到 200，用于支撑群发短信的收件人选择：腾讯云短信 SendSms 接口
 * 单次请求最多提交 200 个手机号，收件人页需要「一页 = 单次发送上限」的语义。
 *
 * 注意该值只做上限钳制：现有传 20 / 100 的调用方行为不变，仅主动传更大值的
 * 调用方受益。调整前请确认 DB 侧排序索引能承受单次 200 行的取数。
 */
export const MARKETING_MAX_PAGE_SIZE = 200;

export function resolveMarketingPagination(
  page: number | undefined,
  pageSize: number | undefined,
  defaultPageSize = 20,
  maxPageSize = MARKETING_MAX_PAGE_SIZE,
): MarketingResolvedPagination {
  const safePage = page && page > 0 ? page : 1;
  const safeSize = pageSize && pageSize > 0 ? pageSize : defaultPageSize;
  const take = Math.min(safeSize, maxPageSize);
  return { page: safePage, skip: (safePage - 1) * take, take };
}

export function buildMarketingPaginationMeta(
  total: number,
  page: number,
  pageSize: number,
): MarketingPaginationMeta {
  return {
    page,
    pageSize,
    total,
    totalPages: Math.max(Math.ceil(total / pageSize), 1),
  };
}

// ─── 顾客等级计算（和前端 calcCustomerTier 完全一致，分为单位）────────

/** 各等级最低累计消费金额门槛（分），仅作为无配置时的兆底值 */
export const TIER_THRESHOLDS: Record<MarketingCustomerTierValue, number> = {
  regular: 0,
  gold: 200000,
  diamond: 1000000,
};

/**
 * 从存储的会员等级设置中提取 tier 阈值（分）。
 * 将设置层的 gold/platinum/diamond 映射为顾客 tier 层的 regular/gold/diamond：
 *  - gold tier 门槛 ← platinum.spendThreshold（第二级）
 *  - diamond tier 门槛 ← diamond.spendThreshold（第三级）
 */
export function extractTierThresholdsFromSettings(
  levels: ReadonlyArray<{ id: string; spendThreshold: number }>,
): Pick<Record<MarketingCustomerTierValue, number>, 'gold' | 'diamond'> {
  const platinum = levels.find((l) => l.id === 'platinum');
  const diamond = levels.find((l) => l.id === 'diamond');
  return {
    gold: (platinum?.spendThreshold ?? TIER_THRESHOLDS.gold / 100) * 100,
    diamond: (diamond?.spendThreshold ?? TIER_THRESHOLDS.diamond / 100) * 100,
  };
}

/**
 * 根据累计消费金额（分）计算顾客等级。
 * 可传入自定义阈值（从会员等级设置中读取），未传时使用硬编码兆底值。
 */
export function calcCustomerTier(
  totalSpent: number,
  thresholds?: { gold?: number; diamond?: number },
): MarketingCustomerTierValue {
  const goldThreshold = thresholds?.gold ?? TIER_THRESHOLDS.gold;
  const diamondThreshold = thresholds?.diamond ?? TIER_THRESHOLDS.diamond;
  if (totalSpent >= diamondThreshold) return 'diamond';
  if (totalSpent >= goldThreshold) return 'gold';
  return 'regular';
}

// ─── 顾客状态计算（和前端 calcCustomerStatus 完全一致）────────────────

/** 新客定义：加入门店后 7 个自然日内。 */
export const NEW_CUSTOMER_WINDOW_DAYS = 7;

/** 活跃定义：最近 30 天内有消费。 */
export const ACTIVE_CUSTOMER_WINDOW_DAYS = 30;

/** 沉睡定义：最近 31 至 90 天有消费。 */
export const DORMANT_CUSTOMER_WINDOW_DAYS = 90;

/**
 * 根据加入门店时间与最后消费时间计算顾客状态。
 * 新客优先判断，加入门店后 7 天内即使已有消费仍属于新客。
 */
export function calcCustomerStatus(
  registeredAt: Date,
  lastVisitAt: Date | null,
): MarketingCustomerStatus {
  const daysSinceRegistered =
    (Date.now() - registeredAt.getTime()) / (1000 * 60 * 60 * 24);
  if (
    daysSinceRegistered >= 0 &&
    daysSinceRegistered <= NEW_CUSTOMER_WINDOW_DAYS
  ) {
    return 'new';
  }
  if (!lastVisitAt) return 'lost';
  const daysSinceVisit =
    (Date.now() - lastVisitAt.getTime()) / (1000 * 60 * 60 * 24);
  if (daysSinceVisit <= ACTIVE_CUSTOMER_WINDOW_DAYS) return 'active';
  if (daysSinceVisit <= DORMANT_CUSTOMER_WINDOW_DAYS) return 'dormant';
  return 'lost';
}

// ─── 活动状态计算（和前端 calcPromotionStatus 完全一致）────────────────

/**
 * 根据开始/结束时间计算活动状态
 */
export function calcPromotionStatus(
  startAt: Date,
  endAt: Date,
): MarketingPromotionStatus {
  const now = Date.now();
  if (now < startAt.getTime()) return 'upcoming';
  if (now > endAt.getTime()) return 'ended';
  return 'active';
}

// ─── 手机号归一化 & 脱敏 ──────────────────────────────────────────────

/**
 * 手机号归一化：去除国家码 +86、空格、连字符等非数字字符，
 * 返回纯 11 位国内手机号；无法归一化时返回 null。
 */
export function normalizePhone(
  phone: string | null | undefined,
): string | null {
  if (!phone) return null;
  // 去除所有非数字字符
  let digits = phone.replace(/\D/g, '');
  // 去除中国国家码 86（如果以 86 开头且总长度 > 11）
  if (digits.startsWith('86') && digits.length > 11) {
    digits = digits.slice(2);
  }
  // 中国大陆手机号固定 11 位
  if (digits.length !== 11) return null;
  return digits;
}

/**
 * 手机号脱敏：138****0001
 * 先归一化，再保留前 3 位和后 4 位，中间用 **** 替代。
 * 无法归一化的号码返回空字符串。
 */
export function maskPhone(phone: string | null): string {
  const normalized = normalizePhone(phone);
  if (!normalized) return '';
  return `${normalized.slice(0, 3)}****${normalized.slice(-4)}`;
}

// ─── 充值金额合计 ──────────────────────────────────────────────────────
// 注意：totalAmount 已在数据库 marketing_recharges.total_amount 列存储，
// 新代码应直接读取 totalAmount 字段，不再手动 amount + giftAmount。
// 此函数仅作兜底兼容，待确认无调用方后可移除。

/** @deprecated 新代码应直接读取 totalAmount 字段，不再手动计算 */
export function calcRechargeTotal(amount: number, giftAmount: number): number {
  return Money.fromDbCents(amount)
    .add(Money.fromDbCents(giftAmount))
    .toDbCents();
}

// ─── service 层内部 query 类型（不直接依赖 DTO class）────────────────

export interface CustomerListQuery {
  storeId: number;
  status?: MarketingCustomerStatus;
  keyword?: string;
  page?: number;
  pageSize?: number;
}

export interface RechargeListQuery {
  storeId: number;
  customerId?: number;
  /** createdAt 开始时间（ms 时间戳，包含） */
  startMs?: number;
  /** createdAt 结束时间（ms 时间戳，包含） */
  endMs?: number;
  page?: number;
  pageSize?: number;
}

export interface ConsumptionListQuery {
  storeId: number;
  customerId: number;
  page?: number;
  pageSize?: number;
}

export interface PointsRecordListQuery {
  storeId: number;
  customerId?: number;
  type?: MarketingPointsChangeTypeValue;
  startMs?: number;
  endMs?: number;
  page?: number;
  pageSize?: number;
}

export interface PromotionListQuery {
  storeId: number;
  status?: MarketingPromotionStatus;
  page?: number;
  pageSize?: number;
}

export interface ProductListQuery {
  storeId: number;
  categoryId?: number;
  sortBy?: MarketingProductSortValue;
}

export interface OverviewQuery {
  storeId: number;
}

// ─── 活动校验 & 错误处理工具函数 ──────────────────────────────────────

/** 校验活动时间范围合法性（纯函数，无副作用） */
export function assertPromotionRange(startAt: Date, endAt: Date): void {
  if (endAt <= startAt) {
    throw new BadRequestException('结束时间必须晚于开始时间');
  }
  // B10：禁止创建/编辑已结束的活动
  if (endAt < new Date()) {
    throw new BadRequestException('活动结束时间不能早于当前时间');
  }
}

/**
 * 包装 Prisma P2002 唯一索引冲突为 ConflictException（纯函数，无副作用）。
 * 用于 create/update 并发场景的兜底捕获。
 */
export function throwOnPromotionTypeConflict(err: unknown): never {
  if (
    err instanceof Prisma.PrismaClientKnownRequestError &&
    err.code === 'P2002'
  ) {
    throw new ConflictException(PROMOTION_TYPE_CONFLICT_MESSAGE);
  }
  throw err;
}

/**
 * 活动删除失败的 Prisma 错误转换（纯函数）：
 * 外键引用冲突转 409、并发重复删除转 404，避免原始错误落入全局过滤器返回 500
 * 并在非生产环境把 SQL 调用栈与内部路径暴露给前端。
 */
export function throwOnPromotionDeleteError(err: unknown): never {
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (err.code === 'P2003' || err.code === 'P2014') {
      throw new ConflictException(
        '该活动已被业务记录引用，无法删除，请下架处理',
      );
    }
    if (err.code === 'P2025') {
      throw new NotFoundException('活动不存在或已被删除');
    }
  }
  throw err;
}
