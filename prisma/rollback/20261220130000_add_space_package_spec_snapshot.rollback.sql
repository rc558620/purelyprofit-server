/* 回滚：非餐饮固定套餐支持规格商品（20261220130000_add_space_package_spec_snapshot） */
DROP TABLE IF EXISTS "club_voucher_order_space_package_line_specs";
DROP TABLE IF EXISTS "marketing_product_space_package_line_specs";

ALTER TABLE "space_session_package_items"
  DROP COLUMN IF EXISTS "spec_signature",
  DROP COLUMN IF EXISTS "specs_snapshot";

ALTER TABLE "club_voucher_order_space_package_lines"
  DROP COLUMN IF EXISTS "spec_signature",
  DROP COLUMN IF EXISTS "base_price_fen",
  DROP COLUMN IF EXISTS "spec_extra_amount_fen";

ALTER TABLE "marketing_product_space_package_lines"
  DROP COLUMN IF EXISTS "spec_signature",
  DROP COLUMN IF EXISTS "base_price_fen",
  DROP COLUMN IF EXISTS "spec_extra_amount_fen";
