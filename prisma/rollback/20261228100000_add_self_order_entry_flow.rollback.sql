-- 回滚 20261228100000_add_self_order_entry_flow 的结构变更（不回滚已产生的 SpaceSessionItem 与 SaleOrder 业务账务数据）。
-- 执行前必须先回滚应用代码，避免旧代码误读已录入自助订单。

-- DropIndex
DROP INDEX IF EXISTS "idx_self_orders_store_entry_created";
DROP INDEX IF EXISTS "self_orders_session_id_entry_status_idx";

-- AlterTable
ALTER TABLE "self_order_items" DROP COLUMN IF EXISTS "image_url";

ALTER TABLE "self_orders"
  DROP COLUMN IF EXISTS "settled_at",
  DROP COLUMN IF EXISTS "reject_reason",
  DROP COLUMN IF EXISTS "rejected_by_name",
  DROP COLUMN IF EXISTS "rejected_by",
  DROP COLUMN IF EXISTS "rejected_at",
  DROP COLUMN IF EXISTS "entered_by_name",
  DROP COLUMN IF EXISTS "entered_by",
  DROP COLUMN IF EXISTS "entered_at",
  DROP COLUMN IF EXISTS "entry_status";

-- DropEnum
DROP TYPE IF EXISTS "SelfOrderEntryStatus";
