/* ── 会员累计指标物化 + 平台侧封禁状态落库 ────────────────────────────────
 *
 * 1) store_member_metrics：按门店一行的累计汇总额
 *    - recharge_count / recharged_amount_fen / last_recharged_at
 *      口径：store_membership_orders WHERE status='paid' AND payment_channel='wechat'
 *      （与会员列表 / 详情原 `groupBy(storeId)` 完全一致）
 *    - admin_grant_count
 *      口径：store_membership_orders WHERE status='paid' AND payment_channel<>'wechat'
 *    - total_revenue_fen
 *      口径：sale_orders.total_revenue 求和（与会员列表「按营业额排序」同源）
 *    写入时增量维护（见 store-member-metric.query.ts）；本迁移负责一次性回填。
 *
 * 2) pulse_member_states：平台侧封禁状态
 *    原先封禁原因只存 Redis，列表 status=banned 只能内存过滤。
 *
 * 回填策略：先按有订单 / 销售记录的门店 INSERT（补齐缺失行），
 * 再 UPDATE 覆盖已有行的累计值。两张语句都是集合操作，不随门店数循环。
 *
 * 上线提示：表规模较大时可在低峰执行；本迁移不建 CONCURRENTLY 索引，
 * 新增表为空，无阻塞风险。
 * 回滚见 prisma/rollback/20261205140000_add_store_member_metrics.rollback.sql
 */

CREATE TABLE IF NOT EXISTS "store_member_metrics" (
  "store_id"             INTEGER      NOT NULL,
  "recharge_count"       INTEGER      NOT NULL DEFAULT 0,
  "recharged_amount_fen" INTEGER      NOT NULL DEFAULT 0,
  "last_recharged_at"    TIMESTAMP(3),
  "admin_grant_count"    INTEGER      NOT NULL DEFAULT 0,
  "total_revenue_fen"    BIGINT       NOT NULL DEFAULT 0,
  "created_at"           TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at"           TIMESTAMP(3) NOT NULL,
  CONSTRAINT "store_member_metrics_pkey" PRIMARY KEY ("store_id")
);

CREATE INDEX IF NOT EXISTS "idx_store_member_metrics_revenue"
  ON "store_member_metrics" ("total_revenue_fen" DESC, "store_id" ASC);

ALTER TABLE "store_member_metrics"
  ADD CONSTRAINT "store_member_metrics_store_id_fkey"
  FOREIGN KEY ("store_id") REFERENCES "stores"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE IF NOT EXISTS "pulse_member_states" (
  "store_id"   INTEGER      NOT NULL,
  "ban_reason" TEXT,
  "banned_at"  TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "pulse_member_states_pkey" PRIMARY KEY ("store_id")
);

CREATE INDEX IF NOT EXISTS "idx_pulse_member_states_banned"
  ON "pulse_member_states" ("banned_at")
  WHERE "ban_reason" IS NOT NULL;

ALTER TABLE "pulse_member_states"
  ADD CONSTRAINT "pulse_member_states_store_id_fkey"
  FOREIGN KEY ("store_id") REFERENCES "stores"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

-- ── 回填：累计营业额 ────────────────────────────────────────────────────
INSERT INTO "store_member_metrics" ("store_id", "total_revenue_fen", "created_at", "updated_at")
SELECT
  so."store_id",
  COALESCE(SUM(so."total_revenue"), 0)::bigint,
  NOW() AT TIME ZONE 'UTC',
  NOW() AT TIME ZONE 'UTC'
FROM "sale_orders" so
GROUP BY so."store_id"
ON CONFLICT ("store_id") DO UPDATE
  SET "total_revenue_fen" = EXCLUDED."total_revenue_fen",
      "updated_at" = EXCLUDED."updated_at";

-- ── 回填：累计充值（微信） / 后台设置等级笔数 ───────────────────────────
INSERT INTO "store_member_metrics" (
  "store_id",
  "recharge_count",
  "recharged_amount_fen",
  "last_recharged_at",
  "admin_grant_count",
  "created_at",
  "updated_at"
)
SELECT
  o."store_id",
  COUNT(*) FILTER (WHERE o."payment_channel" = 'wechat')::int,
  COALESCE(SUM(o."amount") FILTER (WHERE o."payment_channel" = 'wechat'), 0)::int,
  MAX(o."created_at") FILTER (WHERE o."payment_channel" = 'wechat'),
  COUNT(*) FILTER (WHERE o."payment_channel" <> 'wechat')::int,
  NOW() AT TIME ZONE 'UTC',
  NOW() AT TIME ZONE 'UTC'
FROM "store_membership_orders" o
WHERE o."status" = 'paid'
GROUP BY o."store_id"
ON CONFLICT ("store_id") DO UPDATE
  SET "recharge_count" = EXCLUDED."recharge_count",
      "recharged_amount_fen" = EXCLUDED."recharged_amount_fen",
      "last_recharged_at" = EXCLUDED."last_recharged_at",
      "admin_grant_count" = EXCLUDED."admin_grant_count",
      "updated_at" = EXCLUDED."updated_at";
