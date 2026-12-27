import {
  CARD_DEDUCTION_PRODUCT_NAME,
  PACKAGE_PAID_PRODUCT_NAME,
  PREPAID_DEDUCTION_PRODUCT_NAME,
  RENEW_DEDUCTION_PRODUCT_NAME,
  SELF_ORDER_DEDUCTION_PRODUCT_NAME,
} from './commerce.sales-item.utils';
import {
  SALES_ITEM_EXCLUDED_WHERE_SQL,
  SALES_ITEM_GOODS_COST_CENTS_SQL,
  SALES_ITEM_PROFIT_CENTS_SQL,
  SALES_ITEM_QUANTITY_SQL,
  SALES_ITEM_REVENUE_CENTS_SQL,
  SELF_ORDER_DEDUCTION_ROW_SUFFIX,
} from './sales-item-sql';

describe('sales-item-sql 片段', () => {
  it('排除条件内联全部 6 个商品名字面量且不产生绑定参数', () => {
    const names = [
      PREPAID_DEDUCTION_PRODUCT_NAME,
      '预付抵扣',
      RENEW_DEDUCTION_PRODUCT_NAME,
      SELF_ORDER_DEDUCTION_PRODUCT_NAME,
      PACKAGE_PAID_PRODUCT_NAME,
      CARD_DEDUCTION_PRODUCT_NAME,
    ];
    const normalizedSql = SALES_ITEM_EXCLUDED_WHERE_SQL.strings
      .join('')
      .replace(/\s+/g, ' ')
      .trim();

    expect(normalizedSql).toBe(
      `soi.product_name NOT IN (${names.map((name) => `'${name}'`).join(', ')})`,
    );
    expect(SALES_ITEM_EXCLUDED_WHERE_SQL.values).toEqual([]);
    for (const name of names) {
      expect(SALES_ITEM_EXCLUDED_WHERE_SQL.values).not.toContain(name);
    }
  });

  it('其它金额与件数表达式仍保持参数化与原有冲减语义片段', () => {
    const expectedSuffixParam = `%${SELF_ORDER_DEDUCTION_ROW_SUFFIX}`;
    for (const fragment of [
      SALES_ITEM_REVENUE_CENTS_SQL,
      SALES_ITEM_PROFIT_CENTS_SQL,
      SALES_ITEM_GOODS_COST_CENTS_SQL,
      SALES_ITEM_QUANTITY_SQL,
    ]) {
      expect(fragment.values).toEqual([expectedSuffixParam]);
      expect(fragment.strings.join('')).toContain('soi.product_name LIKE');
    }
    expect(SALES_ITEM_REVENUE_CENTS_SQL.strings.join('')).toContain(
      '-soi.sale_price * soi.quantity',
    );
    expect(SALES_ITEM_PROFIT_CENTS_SQL.strings.join('')).toContain(
      '-soi.profit * soi.quantity',
    );
    expect(SALES_ITEM_GOODS_COST_CENTS_SQL.strings.join('')).toContain(
      '-(soi.sale_price - soi.profit) * soi.quantity',
    );
  });
});
