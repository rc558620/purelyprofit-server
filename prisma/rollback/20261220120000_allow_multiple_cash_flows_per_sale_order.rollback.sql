/* 回滚：一笔销售单允许多条现金流（20261220120000_allow_multiple_cash_flows_per_sale_order）
 *
 * 恢复唯一索引前必须确认不存在同一 sale_order_id 的多条流水，否则脚本会主动报错中止，
 * 需先人工合并/清理重复现金流后再执行。
 */
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "finance_cash_flow_records"
    WHERE "sale_order_id" IS NOT NULL
    GROUP BY "sale_order_id"
    HAVING COUNT(*) > 1
  ) THEN
    RAISE EXCEPTION '存在同一 sale_order_id 的多条现金流，无法恢复唯一索引，请先人工合并';
  END IF;
END $$;

DROP INDEX IF EXISTS "finance_cash_flow_records_sale_order_id_idx";
CREATE UNIQUE INDEX "finance_cash_flow_records_sale_order_id_key"
  ON "finance_cash_flow_records"("sale_order_id");
