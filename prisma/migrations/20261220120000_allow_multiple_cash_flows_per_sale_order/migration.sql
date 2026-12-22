-- 一笔销售单允许多条现金流：空间套餐已付（platform）与现场加购/空间费（结账支付方式）需分列落账。
-- 回滚：在确认不存在同一 sale_order_id 多条流水后，可删除普通索引并恢复唯一索引：
--   DROP INDEX "finance_cash_flow_records_sale_order_id_idx";
--   CREATE UNIQUE INDEX "finance_cash_flow_records_sale_order_id_key" ON "finance_cash_flow_records"("sale_order_id");
DROP INDEX IF EXISTS "finance_cash_flow_records_sale_order_id_key";
CREATE INDEX "finance_cash_flow_records_sale_order_id_idx" ON "finance_cash_flow_records"("sale_order_id");
