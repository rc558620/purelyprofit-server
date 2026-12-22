-- 非餐饮固定套餐支持规格商品：增量兼容迁移，旧无规格行以空签名/零加价保留
-- 1) 模板行与券单冻结行补充规格签名、基础价与规格加价快照字段（历史数据回填为原单价）
ALTER TABLE "marketing_product_space_package_lines"
  ADD COLUMN "spec_signature" VARCHAR(128) NOT NULL DEFAULT '',
  ADD COLUMN "base_price_fen" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "spec_extra_amount_fen" INTEGER NOT NULL DEFAULT 0;
UPDATE "marketing_product_space_package_lines"
  SET "base_price_fen" = "unit_price_fen"
  WHERE "base_price_fen" = 0;

ALTER TABLE "club_voucher_order_space_package_lines"
  ADD COLUMN "spec_signature" VARCHAR(128) NOT NULL DEFAULT '',
  ADD COLUMN "base_price_fen" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "spec_extra_amount_fen" INTEGER NOT NULL DEFAULT 0;
UPDATE "club_voucher_order_space_package_lines"
  SET "base_price_fen" = "unit_original_price_fen"
  WHERE "base_price_fen" = 0;

-- 2) 模板规格快照表
CREATE TABLE "marketing_product_space_package_line_specs" (
    "id" SERIAL NOT NULL,
    "line_id" INTEGER NOT NULL,
    "spec_option_id" INTEGER NOT NULL,
    "spec_group_name_snapshot" VARCHAR(100),
    "spec_option_name_snapshot" VARCHAR(100) NOT NULL,
    "extra_price_fen" INTEGER NOT NULL DEFAULT 0,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "marketing_product_space_package_line_specs_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "uq_marketing_space_package_line_specs_line_option" ON "marketing_product_space_package_line_specs"("line_id", "spec_option_id");
CREATE INDEX "idx_marketing_space_package_line_specs_spec_option" ON "marketing_product_space_package_line_specs"("spec_option_id");
ALTER TABLE "marketing_product_space_package_line_specs" ADD CONSTRAINT "marketing_product_space_package_line_specs_line_id_fkey" FOREIGN KEY ("line_id") REFERENCES "marketing_product_space_package_lines"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "marketing_product_space_package_line_specs" ADD CONSTRAINT "marketing_product_space_package_line_specs_spec_option_id_fkey" FOREIGN KEY ("spec_option_id") REFERENCES "scan_ordering_spec_options"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- 3) 券单冻结规格快照表
CREATE TABLE "club_voucher_order_space_package_line_specs" (
    "id" SERIAL NOT NULL,
    "order_space_line_id" INTEGER NOT NULL,
    "spec_option_id" INTEGER NOT NULL,
    "spec_group_name_snapshot" VARCHAR(100),
    "spec_option_name_snapshot" VARCHAR(100) NOT NULL,
    "extra_price_fen" INTEGER NOT NULL DEFAULT 0,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "club_voucher_order_space_package_line_specs_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "idx_club_voucher_order_space_line_specs_line_sort" ON "club_voucher_order_space_package_line_specs"("order_space_line_id", "sort_order");
ALTER TABLE "club_voucher_order_space_package_line_specs" ADD CONSTRAINT "club_voucher_order_space_package_line_specs_order_space_li_fkey" FOREIGN KEY ("order_space_line_id") REFERENCES "club_voucher_order_space_package_lines"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 4) 会话履约行冻结规格快照（读券/开台打印/会话详情统一读取）
ALTER TABLE "space_session_package_items"
  ADD COLUMN "spec_signature" VARCHAR(128) NOT NULL DEFAULT '',
  ADD COLUMN "specs_snapshot" JSONB;
