-- 第八节数据库设计检查清单落地补充：
-- 1) 模板行规范化唯一键（同版本内 goods:{productId} / service:{sha256 配置签名} 由数据库兜底）
ALTER TABLE "marketing_product_space_package_lines" ADD COLUMN "line_key" VARCHAR(128) NOT NULL;
CREATE UNIQUE INDEX "uq_marketing_space_package_lines_version_key" ON "marketing_product_space_package_lines"("version_id", "line_key");

-- 2) 关键字段 CHECK 约束（应用层已校验，数据库再兜底非法值）
ALTER TABLE "marketing_product_space_package_lines" ADD CONSTRAINT "chk_marketing_space_package_lines_kind" CHECK ("kind" IN ('goods', 'service'));
ALTER TABLE "marketing_product_space_package_lines" ADD CONSTRAINT "chk_marketing_space_package_lines_qty" CHECK ("quantity_per_pack" > 0 AND "unit_price_fen" > 0 AND "line_amount_fen" = "unit_price_fen" * "quantity_per_pack");
ALTER TABLE "marketing_product_space_package_lines" ADD CONSTRAINT "chk_marketing_space_package_lines_goods_product" CHECK (("kind" = 'goods' AND "product_id" IS NOT NULL) OR ("kind" = 'service' AND "product_id" IS NULL));
ALTER TABLE "marketing_product_package_versions" ADD CONSTRAINT "chk_marketing_package_versions_space_policy" CHECK ("space_policy" IS NULL OR "space_policy" IN ('no_fee', 'waived', 'included_minutes', 'separately_timed'));
ALTER TABLE "marketing_product_package_versions" ADD CONSTRAINT "chk_marketing_package_versions_space_fields" CHECK (
  "space_policy" IS NULL
  OR ("space_policy" = 'included_minutes' AND "space_included_minutes" IS NOT NULL AND "space_included_minutes" > 0 AND "space_hourly_rate_fen" IS NOT NULL AND "space_hourly_rate_fen" > 0)
  OR ("space_policy" = 'separately_timed' AND "space_included_minutes" IS NULL AND "space_hourly_rate_fen" IS NOT NULL AND "space_hourly_rate_fen" > 0)
  OR ("space_policy" IN ('no_fee', 'waived') AND "space_included_minutes" IS NULL AND "space_hourly_rate_fen" IS NULL)
);
ALTER TABLE "club_voucher_order_space_package_lines" ADD CONSTRAINT "chk_club_voucher_order_space_lines_kind" CHECK ("kind" IN ('goods', 'service'));
ALTER TABLE "club_voucher_order_space_package_lines" ADD CONSTRAINT "chk_club_voucher_order_space_lines_qty" CHECK ("quantity_per_pack" > 0 AND "purchase_quantity" > 0 AND "total_quantity" = "quantity_per_pack" * "purchase_quantity" AND "line_original_amount_fen" = "unit_original_price_fen" * "total_quantity");
ALTER TABLE "club_voucher_order_space_package_lines" ADD CONSTRAINT "chk_club_voucher_order_space_lines_goods_product" CHECK (("kind" = 'goods' AND "product_id" IS NOT NULL) OR ("kind" = 'service' AND "product_id" IS NULL));
ALTER TABLE "club_voucher_orders" ADD CONSTRAINT "chk_club_voucher_orders_space_policy" CHECK ("space_policy" IS NULL OR "space_policy" IN ('no_fee', 'waived', 'included_minutes', 'separately_timed'));

-- 3) 会话履约行按商品对账/汇总查询索引
CREATE INDEX "idx_space_session_package_items_product" ON "space_session_package_items"("product_id");
