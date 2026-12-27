// 销售明细 SQL 金额口径片段：统一排除虚拟抵扣行、正确净额扣减自助下单抵扣行。
//
// 落库事实：空间结账的抵扣行（预付款/续费/团购套餐已付/自助下单抵扣）在
// sale_order_items 中以正数保存，读取侧需按业务语义还原：
// - 预付款/续费抵扣/团购套餐已付：整行不计入营业额与利润；
// - 自助下单抵扣行（「商品名 · 自助下单抵扣」）：与同名正向商品行成对出现，
//   已在小程序侧单独生成销售单，本单需按负向冲减净额为 0，且不计件数。
// 所有看板/统计/报表 SQL 必须复用本文件片段，避免各写一套 WHERE 导致口径漂移。
import { Prisma } from '@prisma/client';
import {
  CARD_DEDUCTION_PRODUCT_NAME,
  PACKAGE_PAID_PRODUCT_NAME,
  PREPAID_DEDUCTION_PRODUCT_NAME,
  RENEW_DEDUCTION_PRODUCT_NAME,
  SELF_ORDER_DEDUCTION_PRODUCT_NAME,
} from './commerce.sales-item.utils';

/** 自助下单抵扣行后缀（「 · 自助下单抵扣」） */
export const SELF_ORDER_DEDUCTION_ROW_SUFFIX = ` · ${SELF_ORDER_DEDUCTION_PRODUCT_NAME}`;

/**
 * 把代码内固定的抵扣商品名转义为 SQL 字符串字面量。
 * 仅用于模块加载期生成静态谓词，禁止传入外部用户输入。
 */
function escapeSqlStringLiteral(value: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.includes(';') ||
    value.includes('\0')
  ) {
    throw new Error(`非法的 SQL 字面量常量: ${String(value)}`);
  }
  return `'${value.replace(/'/g, "''")}'`;
}

const SALES_ITEM_EXCLUDED_NAMES_SQL = Prisma.raw(
  [
    PREPAID_DEDUCTION_PRODUCT_NAME,
    '预付抵扣',
    RENEW_DEDUCTION_PRODUCT_NAME,
    SELF_ORDER_DEDUCTION_PRODUCT_NAME,
    PACKAGE_PAID_PRODUCT_NAME,
    CARD_DEDUCTION_PRODUCT_NAME,
  ]
    .map(escapeSqlStringLiteral)
    .join(', '),
);

/**
 * 虚拟抵扣行过滤条件（固定使用 `soi` 表别名，要求调用方 SQL 以 `soi` 引用明细表）。
 * 注意：不包含自助下单后缀行——该行需要以负向金额参与净额计算，而非整行剔除。
 * 使用内联 SQL 字面量而非 $n 占位符，保证 PG generic plan 能静态匹配部分索引谓词。
 */
export const SALES_ITEM_EXCLUDED_WHERE_SQL = Prisma.sql`
  soi.product_name NOT IN (${SALES_ITEM_EXCLUDED_NAMES_SQL})
`;

/** 销售营业额（分）表达式：自助下单抵扣行落库为正数，SQL 侧取负号冲减配对正向行 */
export const SALES_ITEM_REVENUE_CENTS_SQL = Prisma.sql`
  CASE
    WHEN soi.product_name LIKE ${`%${SELF_ORDER_DEDUCTION_ROW_SUFFIX}`}
      THEN -soi.sale_price * soi.quantity
    ELSE soi.sale_price * soi.quantity
  END
`;

/** 销售利润（分）表达式：与营业额同口径冲减自助下单抵扣行 */
export const SALES_ITEM_PROFIT_CENTS_SQL = Prisma.sql`
  CASE
    WHEN soi.product_name LIKE ${`%${SELF_ORDER_DEDUCTION_ROW_SUFFIX}`}
      THEN -soi.profit * soi.quantity
    ELSE soi.profit * soi.quantity
  END
`;

/** 商品成本（分）表达式：自助下单抵扣行按负向冲减，成对净额为 0 */
export const SALES_ITEM_GOODS_COST_CENTS_SQL = Prisma.sql`
  CASE
    WHEN soi.product_name LIKE ${`%${SELF_ORDER_DEDUCTION_ROW_SUFFIX}`}
      THEN -(soi.sale_price - soi.profit) * soi.quantity
    ELSE (soi.sale_price - soi.profit) * soi.quantity
  END
`;

/** 销售件数表达式：自助下单抵扣行是冲减载体，不贡献真实件数 */
export const SALES_ITEM_QUANTITY_SQL = Prisma.sql`
  CASE
    WHEN soi.product_name LIKE ${`%${SELF_ORDER_DEDUCTION_ROW_SUFFIX}`}
      THEN 0
    ELSE soi.quantity
  END
`;
