/* 回滚：非餐饮空间套餐全链路数据模型（20261220100000_add_non_catering_space_package）
 *
 * 执行前确认：已停止新空间套餐销售/开台并回滚应用代码；历史普通券（space + package_version=0）
 * 需保留的数据不应执行本脚本（会删除空间套餐相关表与列，属破坏性清理）。
 */
-- 1) 会话幂等 / 履约人员 / 履约行
DROP TABLE IF EXISTS "space_session_open_idempotencies";
DROP TABLE IF EXISTS "space_session_package_service_assignments";
DROP TABLE IF EXISTS "space_session_package_items";

ALTER TABLE "space_sessions"
  DROP CONSTRAINT IF EXISTS "space_sessions_voucher_order_id_fkey";
DROP INDEX IF EXISTS "space_sessions_voucher_order_id_key";
ALTER TABLE "space_sessions"
  DROP COLUMN IF EXISTS "package_cost_fen",
  DROP COLUMN IF EXISTS "package_hourly_rate_fen",
  DROP COLUMN IF EXISTS "package_included_minutes",
  DROP COLUMN IF EXISTS "package_name_snapshot",
  DROP COLUMN IF EXISTS "package_paid_amount_fen",
  DROP COLUMN IF EXISTS "package_space_policy",
  DROP COLUMN IF EXISTS "voucher_order_id";

-- 2) 券单空间套餐冻结快照
DROP TABLE IF EXISTS "club_voucher_order_space_package_space_types";
DROP TABLE IF EXISTS "club_voucher_order_space_package_lines";

DROP INDEX IF EXISTS "uq_club_voucher_orders_used_session_id";
CREATE INDEX "club_voucher_orders_used_session_id_idx" ON "club_voucher_orders"("used_session_id");
ALTER TABLE "club_voucher_orders"
  DROP COLUMN IF EXISTS "space_hourly_rate_fen",
  DROP COLUMN IF EXISTS "space_included_minutes",
  DROP COLUMN IF EXISTS "space_package_cost_fen",
  DROP COLUMN IF EXISTS "space_policy",
  DROP COLUMN IF EXISTS "space_reference_price_fen",
  DROP COLUMN IF EXISTS "space_usage_notes";

-- 3) 模板空间套餐规则与明细
DROP TABLE IF EXISTS "marketing_product_space_package_space_types";
DROP TABLE IF EXISTS "marketing_product_space_package_lines";
ALTER TABLE "marketing_product_package_versions"
  DROP COLUMN IF EXISTS "space_hourly_rate_fen",
  DROP COLUMN IF EXISTS "space_included_minutes",
  DROP COLUMN IF EXISTS "space_policy",
  DROP COLUMN IF EXISTS "space_reference_price_fen",
  DROP COLUMN IF EXISTS "space_usage_notes";
