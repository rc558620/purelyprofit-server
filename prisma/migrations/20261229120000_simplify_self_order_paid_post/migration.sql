-- 自助下单收敛为「线上支付成功即入房账」单链路：
-- 只有 paymentStatus = 'paid' 的订单才写入 SpaceSessionItem 并对 B/C 端列表可见；
-- 页面进度统一只看 settledAt（null=已入账，非空=已结账），删除录入/拒单/旧交易状态列。
-- 配套回滚脚本：prisma/rollback/20261229120000_simplify_self_order_paid_post.rollback.sql

-- DropIndex（先显式清理引用旧列的索引，保持跨环境名称一致）
DROP INDEX IF EXISTS "self_orders_session_id_entry_status_idx";
DROP INDEX IF EXISTS "idx_self_orders_store_entry_created";
DROP INDEX IF EXISTS "idx_self_orders_store_status_created";
DROP INDEX IF EXISTS "self_orders_session_id_status_idx";
DROP INDEX IF EXISTS "self_orders_space_id_status_idx";

-- 历史非已支付订单补齐 settledAt（它们本就不会入房账或进列表），保持「settledAt 非空 ⇔ 非待结入账态」不变量
UPDATE "self_orders"
SET "settled_at" = COALESCE("settled_at", "paid_at", "created_at")
WHERE "payment_status" <> 'paid'
  AND "settled_at" IS NULL;

-- AlterTable：删除录入/拒单与旧 status/cancel 列
ALTER TABLE "self_orders"
  DROP COLUMN "status",
  DROP COLUMN "entry_status",
  DROP COLUMN "cancelled_at",
  DROP COLUMN "cancel_reason",
  DROP COLUMN "entered_at",
  DROP COLUMN "entered_by",
  DROP COLUMN "entered_by_name",
  DROP COLUMN "rejected_at",
  DROP COLUMN "rejected_by",
  DROP COLUMN "rejected_by_name",
  DROP COLUMN "reject_reason";

-- DropEnum
DROP TYPE IF EXISTS "SelfOrderStatus";
DROP TYPE IF EXISTS "SelfOrderEntryStatus";

-- CreateIndex
CREATE INDEX "self_orders_session_id_payment_status_idx" ON "self_orders"("session_id", "payment_status");

-- CreateIndex
CREATE INDEX "self_orders_space_id_payment_status_idx" ON "self_orders"("space_id", "payment_status");

-- CreateIndex
CREATE INDEX "idx_self_orders_store_paystatus_created" ON "self_orders"("store_id", "payment_status", "created_at" DESC) WHERE ("deleted_at" IS NULL);
