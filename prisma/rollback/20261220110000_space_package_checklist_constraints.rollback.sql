/* 回滚：空间套餐清单唯一键 / CHECK 约束 / 履约行商品索引（20261220110000_space_package_checklist_constraints） */
DROP INDEX IF EXISTS "idx_space_session_package_items_product";

ALTER TABLE "marketing_product_space_package_lines"
  DROP CONSTRAINT IF EXISTS "chk_marketing_space_package_lines_kind",
  DROP CONSTRAINT IF EXISTS "chk_marketing_space_package_lines_qty",
  DROP CONSTRAINT IF EXISTS "chk_marketing_space_package_lines_goods_product";
ALTER TABLE "marketing_product_package_versions"
  DROP CONSTRAINT IF EXISTS "chk_marketing_package_versions_space_policy",
  DROP CONSTRAINT IF EXISTS "chk_marketing_package_versions_space_fields";
ALTER TABLE "club_voucher_order_space_package_lines"
  DROP CONSTRAINT IF EXISTS "chk_club_voucher_order_space_lines_kind",
  DROP CONSTRAINT IF EXISTS "chk_club_voucher_order_space_lines_qty",
  DROP CONSTRAINT IF EXISTS "chk_club_voucher_order_space_lines_goods_product";
ALTER TABLE "club_voucher_orders"
  DROP CONSTRAINT IF EXISTS "chk_club_voucher_orders_space_policy";

DROP INDEX IF EXISTS "uq_marketing_space_package_lines_version_key";
ALTER TABLE "marketing_product_space_package_lines"
  DROP COLUMN IF EXISTS "line_key";
