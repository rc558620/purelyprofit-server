-- 非餐饮自助下单「先下单 → 商家确认录入空间点单 → 随房结账」闭环。
-- 新增录入状态枚举与操作人/图片快照列；回填历史订单避免上线后历史遗留单卡死当前会话结账。
-- 回滚脚本：prisma/rollback/20261228100000_add_self_order_entry_flow.rollback.sql（注意回滚前需先回滚代码）。

-- CreateEnum
CREATE TYPE "SelfOrderEntryStatus" AS ENUM ('pending_entry', 'entered', 'rejected');

-- AlterTable
ALTER TABLE "self_orders"
  ADD COLUMN "entry_status" "SelfOrderEntryStatus" NOT NULL DEFAULT 'pending_entry',
  ADD COLUMN "entered_at" TIMESTAMP(3),
  ADD COLUMN "entered_by" INTEGER,
  ADD COLUMN "entered_by_name" VARCHAR(64),
  ADD COLUMN "rejected_at" TIMESTAMP(3),
  ADD COLUMN "rejected_by" INTEGER,
  ADD COLUMN "rejected_by_name" VARCHAR(64),
  ADD COLUMN "reject_reason" VARCHAR(200),
  ADD COLUMN "settled_at" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "self_order_items"
  ADD COLUMN "image_url" VARCHAR(500);

-- 历史订单商品行回填商品当前图片快照（product_id 弱引用字符串，先校验纯数字与范围防转换异常）
UPDATE "self_order_items" AS soi
SET "image_url" = p."image"
FROM "products" AS p
WHERE soi."product_id" ~ '^[0-9]{1,9}$'
  AND p."id" = soi."product_id"::int
  AND p."image" IS NOT NULL;

-- 历史已支付自助单原本在支付同事务已写入 SpaceSessionItem，直接标记为已录入（已随旧会话结清的回写 settledAt）
UPDATE "self_orders"
SET
  "entry_status" = 'entered',
  "entered_at" = COALESCE("paid_at", "created_at")
WHERE "status" = 'paid'
  AND "deleted_at" IS NULL;

UPDATE "self_orders" AS so
SET "settled_at" = ss."end_time"
FROM "space_sessions" AS ss
WHERE ss."id" = so."session_id"
  AND ss."status" = 'settled'
  AND so."entry_status" = 'entered'
  AND so."settled_at" IS NULL;

-- 历史未支付（pending_payment）或已取消（cancelled）自助单全部回填为已拒绝（终态不拦截结账）：
-- 防止上线后把历史放弃支付的 pending_payment 订单误判为待录入单，从而把正在使用的房间结账卡死。
UPDATE "self_orders"
SET
  "entry_status" = 'rejected',
  "rejected_at" = COALESCE("cancelled_at", now()),
  "reject_reason" = COALESCE("reject_reason", '历史未支付或已取消自助单自动关闭')
WHERE "status" IN ('pending_payment', 'cancelled');

-- CreateIndex
CREATE INDEX "self_orders_session_id_entry_status_idx" ON "self_orders"("session_id", "entry_status");

-- CreateIndex
CREATE INDEX "idx_self_orders_store_entry_created" ON "self_orders"("store_id", "entry_status", "created_at" DESC) WHERE ("deleted_at" IS NULL);
