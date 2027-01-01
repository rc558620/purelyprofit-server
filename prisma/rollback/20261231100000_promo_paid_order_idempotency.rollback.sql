-- 回滚：推广成交认领订单绑定（20261231100000_promo_paid_order_idempotency）
-- 仅在确认对应版本代码已回滚、不再读写 paid_order_id 后执行；存量已写入的推广成交记录不会删除。

DROP INDEX IF EXISTS "store_membership_promo_records_paid_order_id_key";

ALTER TABLE "store_membership_promo_records"
  DROP COLUMN IF EXISTS "paid_order_id";
