/* 回滚：团购券开台计费配置快照列（20261222100000_add_voucher_order_billing_snapshot）
 *
 * 新增列可空，旧代码不感知额外列；如仅回滚应用代码可先不执行本脚本。
 */
ALTER TABLE "club_voucher_orders"
  DROP COLUMN IF EXISTS "billing_mode_snapshot",
  DROP COLUMN IF EXISTS "hourly_rate_snapshot",
  DROP COLUMN IF EXISTS "countdown_minutes_snapshot",
  DROP COLUMN IF EXISTS "countdown_price_snapshot",
  DROP COLUMN IF EXISTS "auto_checkout_snapshot";
