import { BadRequestException, ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import type { PrismaService } from '../../../prisma/prisma.service';
import { Money } from '../../../shared/money.utils';
import {
  createCategoryRecord,
  findCategoryDuplicateByName,
} from '../categories/categories.query';
import { findProductCodeConflict } from './products.query';
import type { ProductCategoryRecord } from './products.types';

/**
 * 根据售价与成本价推导单件利润。
 *
 * 规则：
 * - 无成本价时，利润 = 售价（未录入成本则默认全为利润）；
 * - 有成本价时，利润 = 售价 − 成本价（允许负数，即亏本商品）。
 *
 * ⚠️ 这是服务端唯一的利润推导来源，前端传入的 profit 字段仅作兼容/预览，
 *    服务端一律忽略，以此杜绝金额篡改风险。
 */
export function deriveProductProfit(
  price: Money,
  costPrice?: Money | null,
): Money {
  if (costPrice === undefined || costPrice === null) {
    return price;
  }
  return price.subtract(costPrice);
}

/** 商品编辑时合并 dto 与现有记录后的金额口径（服务端重算利润用） */
export interface UpdatedProductProfit {
  nextPrice: Money;
  nextCostPrice: Money | null;
  nextProfit: Money;
}

/**
 * 服务端重算利润：合并 dto 与现有记录，推导最终 price / costPrice / profit。
 *
 * dto 未传的字段沿用库内值（分→Money），显式传 null 表示清空成本价。
 */
export function resolveUpdatedProductProfit(
  product: { price: number; costPrice: number | null },
  dto: { price?: number; costPrice?: number | null },
): UpdatedProductProfit {
  const nextPrice =
    dto.price !== undefined
      ? Money.fromInputYuan(dto.price)
      : Money.fromDbCents(product.price);
  const nextCostPrice =
    dto.costPrice !== undefined
      ? dto.costPrice !== null
        ? Money.fromInputYuan(dto.costPrice)
        : null
      : product.costPrice !== null
        ? Money.fromDbCents(product.costPrice)
        : null;
  const nextProfit = deriveProductProfit(nextPrice, nextCostPrice);

  return { nextPrice, nextCostPrice, nextProfit };
}

/**
 * 根据售价与利润推导利润率（百分比数值，如 38.5 表示 38.5%）。
 *
 * 规则：
 * - 售价 ≤ 0 时返回 0（理论上不会出现，因为售价校验已拦截）；
 * - 利润率 = 利润 / 售价 × 100，保留一位小数。
 */
export function deriveProductProfitRate(price: Money, profit: Money): number {
  if (!price.isPositive()) {
    return 0;
  }
  return new Decimal(profit.toDbCents())
    .div(price.toDbCents())
    .mul(100)
    .toDecimalPlaces(1, Decimal.ROUND_HALF_UP)
    .toNumber();
}

/**
 * 校验派生后的利润是否满足业务约束。
 *
 * 当前规则：利润必须 > 0（即成本价不得大于等于售价）。
 * 若后续业务允许负利润，只需移除此函数的调用即可。
 */
export function validateDerivedProfit(profit: Money): void {
  if (!profit.isPositive()) {
    throw new BadRequestException(
      '每单利润必须大于 0（成本价不能大于等于售价）',
    );
  }
}

function buildGeneratedProductCode(now: number, randomPart: number): string {
  return `PRD${now}${randomPart}`;
}

function defaultGenerateProductCode(): string {
  return buildGeneratedProductCode(
    Date.now(),
    Math.floor(Math.random() * 1000),
  );
}

type ProductsPrismaExecutor = PrismaService | Prisma.TransactionClient;

export async function ensureProductCategory(
  prisma: ProductsPrismaExecutor,
  params: {
    storeId: number;
    categoryName: string;
    /** 隐式新建分类前的校验钩子（如会员分类额度校验）；已有分类时不触发 */
    beforeCreate?: () => Promise<void>;
  },
): Promise<ProductCategoryRecord | null> {
  const name = params.categoryName.trim();
  if (name === '') {
    return null;
  }

  const existing = await findCategoryDuplicateByName(prisma, {
    storeId: params.storeId,
    name,
  });
  if (existing) {
    return existing;
  }

  await params.beforeCreate?.();

  // 并发场景下先查后建可能触发 unique constraint，捕获后重新查询
  try {
    const created = await createCategoryRecord(prisma, {
      storeId: params.storeId,
      name,
      icon: null,
    });
    return { id: created.id, name: created.name };
  } catch (error: unknown) {
    if (
      error instanceof Error &&
      'code' in error &&
      (error as { code: string }).code === 'P2002'
    ) {
      // 并发创建导致唯一约束冲突，重新查询已存在的分类
      const concurrent = await findCategoryDuplicateByName(prisma, {
        storeId: params.storeId,
        name,
      });
      return concurrent;
    }
    throw error;
  }
}

export async function ensureUniqueProductCode(
  prisma: ProductsPrismaExecutor,
  params: {
    storeId: number;
    code: string;
    excludeId?: number;
  },
): Promise<void> {
  const existing = await findProductCodeConflict(prisma, params);

  if (existing) {
    throw new ConflictException('商品编号已存在');
  }
}

/**
 * 解析商品编号。
 *
 * - 自定义编号：保留一次前置查重，给用户可读的中文冲突提示；
 * - 自动生成编号：不再先查库。唯一性交给 uq_products_store_code_active
 *   部分唯一索引兜底，createProductRecord 会把并发撞号的 P2002 转成中文冲突异常。
 *
 * 原先「最多 5 轮生成 + 每轮一次查库」既放大创建接口的读往返，
 * 又无法阻止并发下的先查后写竞态；收敛为 0 次读往返 + 库内唯一约束。
 */
export async function resolveProductCode(
  prisma: ProductsPrismaExecutor,
  params: {
    storeId: number;
    code?: string;
    generateCode?: () => string;
  },
): Promise<string> {
  const normalized = params.code?.trim();
  if (normalized) {
    await ensureUniqueProductCode(prisma, {
      storeId: params.storeId,
      code: normalized,
    });
    return normalized;
  }

  const generateCode = params.generateCode ?? defaultGenerateProductCode;
  return generateCode();
}
