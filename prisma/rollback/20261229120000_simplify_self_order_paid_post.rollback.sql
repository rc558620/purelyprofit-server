-- 回滚 20261229120000_simplify_self_order_paid_post（注意：代码须先回滚，再执行本脚本）
DROP INDEX IF EXISTS "self_orders_session_id_payment_status_idx";
DROP INDEX IF EXISTS "self_orders_space_id_payment_status_idx";
DROP INDEX IF EXISTS "idx_self_orders_store_paystatus_created";

DO $$ BEGIN
  CREATE TYPE "SelfOrderStatus" AS ENUM ('pending_payment', 'paid', 'cancelled');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE "SelfOrderEntryStatus" AS ENUM ('pending_entry', 'entered', 'rejected');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE "self_orders"
  ADD COLUMN "status" "SelfOrderStatus" NOT NULL DEFAULT 'pending_payment',
  ADD COLUMN "entry_status" "SelfOrderEntryStatus" NOT NULL DEFAULT 'entered',
  ADD COLUMN "cancelled_at" TIMESTAMP(3),
  ADD COLUMN "cancel_reason" VARCHAR(200),
  ADD COLUMN "entered_at" TIMESTAMP(3),
  ADD COLUMN "entered_by" INTEGER,
  ADD COLUMN "entered_by_name" VARCHAR(64),
  ADD COLUMN "rejected_at" TIMESTAMP(3),
  ADD COLUMN "rejected_by" INTEGER,
  ADD COLUMN "rejected_by_name" VARCHAR(64),
  ADD COLUMN "reject_reason" VARCHAR(200);

UPDATE "self_orders"
SET "status" = CASE WHEN "payment_status" = 'paid' THEN 'paid'::"SelfOrderStatus" ELSE 'pending_payment'::"SelfOrderStatus" END,
    "entry_status" = CASE WHEN "payment_status" = 'paid' THEN 'entered'::"SelfOrderEntryStatus" ELSE 'rejected'::"SelfOrderEntryStatus" END;

CREATE INDEX "self_orders_session_id_entry_status_idx" ON "self_orders"("session_id", "entry_status");
CREATE INDEX "idx_self_orders_store_entry_created" ON "self_orders"("store_id", "entry_status", "created_at" DESC) WHERE ("deleted_at" IS NULL);
CREATE INDEX "idx_self_orders_store_status_created" ON "self_orders"("store_id", "status", "created_at" DESC) WHERE ("deleted_at" IS NULL);
CREATE INDEX "self_orders_session_id_status_idx" ON "self_orders"("session_id", "status");
CREATE INDEX "self_orders_space_id_status_idx" ON "self_orders"("space_id", "status");
