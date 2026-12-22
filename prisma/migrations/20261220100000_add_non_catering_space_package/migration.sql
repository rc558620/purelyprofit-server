-- 非餐饮团购套餐（空间套餐）：增量迁移，历史数据全部留空兼容（历史 space 商品/券仍按普通券）
-- 1) 模板版本空间规则与空间套餐明细/适用空间类型
ALTER TABLE "marketing_product_package_versions" ADD COLUMN     "space_hourly_rate_fen" INTEGER,
ADD COLUMN     "space_included_minutes" INTEGER,
ADD COLUMN     "space_policy" VARCHAR(32),
ADD COLUMN     "space_reference_price_fen" INTEGER,
ADD COLUMN     "space_usage_notes" TEXT;

CREATE TABLE "marketing_product_space_package_lines" (
    "id" SERIAL NOT NULL,
    "version_id" INTEGER NOT NULL,
    "kind" VARCHAR(16) NOT NULL,
    "product_id" INTEGER,
    "product_name_snapshot" VARCHAR(100) NOT NULL,
    "unit_snapshot" VARCHAR(20),
    "category_name_snapshot" VARCHAR(100),
    "image_url_snapshot" VARCHAR(500),
    "quantity_per_pack" INTEGER NOT NULL,
    "unit_price_fen" INTEGER NOT NULL,
    "unit_cost_fen" INTEGER,
    "service_minutes" INTEGER,
    "commission_service_id" INTEGER,
    "commission_service_name_snapshot" VARCHAR(100),
    "line_amount_fen" INTEGER NOT NULL,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "marketing_product_space_package_lines_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "marketing_product_space_package_space_types" (
    "id" SERIAL NOT NULL,
    "version_id" INTEGER NOT NULL,
    "space_type_id" INTEGER NOT NULL,
    "space_type_name_snapshot" VARCHAR(100) NOT NULL,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "marketing_product_space_package_space_types_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "idx_marketing_space_package_lines_version_sort" ON "marketing_product_space_package_lines"("version_id", "sort_order");
CREATE INDEX "idx_marketing_space_package_lines_product" ON "marketing_product_space_package_lines"("product_id");
CREATE INDEX "idx_marketing_space_package_lines_commission" ON "marketing_product_space_package_lines"("commission_service_id");
CREATE INDEX "idx_marketing_space_package_types_space_type" ON "marketing_product_space_package_space_types"("space_type_id");
CREATE UNIQUE INDEX "uq_marketing_space_package_types_version_type" ON "marketing_product_space_package_space_types"("version_id", "space_type_id");

ALTER TABLE "marketing_product_space_package_lines" ADD CONSTRAINT "marketing_product_space_package_lines_version_id_fkey" FOREIGN KEY ("version_id") REFERENCES "marketing_product_package_versions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "marketing_product_space_package_lines" ADD CONSTRAINT "marketing_product_space_package_lines_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "marketing_product_space_package_lines" ADD CONSTRAINT "marketing_product_space_package_lines_commission_service_i_fkey" FOREIGN KEY ("commission_service_id") REFERENCES "commission_services"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "marketing_product_space_package_space_types" ADD CONSTRAINT "marketing_product_space_package_space_types_version_id_fkey" FOREIGN KEY ("version_id") REFERENCES "marketing_product_package_versions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "marketing_product_space_package_space_types" ADD CONSTRAINT "marketing_product_space_package_space_types_space_type_id_fkey" FOREIGN KEY ("space_type_id") REFERENCES "space_types"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- 2) 券单空间套餐冻结规则与明细/适用空间类型；一券一会话唯一约束
ALTER TABLE "club_voucher_orders" ADD COLUMN     "space_hourly_rate_fen" INTEGER,
ADD COLUMN     "space_included_minutes" INTEGER,
ADD COLUMN     "space_package_cost_fen" INTEGER,
ADD COLUMN     "space_policy" VARCHAR(32),
ADD COLUMN     "space_reference_price_fen" INTEGER,
ADD COLUMN     "space_usage_notes" TEXT;

CREATE TABLE "club_voucher_order_space_package_lines" (
    "id" SERIAL NOT NULL,
    "voucher_order_id" INTEGER NOT NULL,
    "kind" VARCHAR(16) NOT NULL,
    "product_id" INTEGER,
    "product_name_snapshot" VARCHAR(100) NOT NULL,
    "unit_snapshot" VARCHAR(20),
    "category_name_snapshot" VARCHAR(100),
    "image_url_snapshot" VARCHAR(500),
    "quantity_per_pack" INTEGER NOT NULL,
    "purchase_quantity" INTEGER NOT NULL,
    "total_quantity" INTEGER NOT NULL,
    "unit_original_price_fen" INTEGER NOT NULL,
    "unit_cost_fen" INTEGER,
    "line_original_amount_fen" INTEGER NOT NULL,
    "service_minutes" INTEGER,
    "commission_service_id" INTEGER,
    "commission_service_name_snapshot" VARCHAR(100),
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "club_voucher_order_space_package_lines_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "club_voucher_order_space_package_space_types" (
    "id" SERIAL NOT NULL,
    "voucher_order_id" INTEGER NOT NULL,
    "space_type_id" INTEGER NOT NULL,
    "space_type_name_snapshot" VARCHAR(100) NOT NULL,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "club_voucher_order_space_package_space_types_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "idx_club_voucher_order_space_lines_order_sort" ON "club_voucher_order_space_package_lines"("voucher_order_id", "sort_order");
CREATE INDEX "idx_club_voucher_order_space_lines_product" ON "club_voucher_order_space_package_lines"("product_id");
CREATE UNIQUE INDEX "uq_club_voucher_order_space_types_order_type" ON "club_voucher_order_space_package_space_types"("voucher_order_id", "space_type_id");
DROP INDEX "club_voucher_orders_used_session_id_idx";
CREATE UNIQUE INDEX "uq_club_voucher_orders_used_session_id" ON "club_voucher_orders"("used_session_id");

ALTER TABLE "club_voucher_order_space_package_lines" ADD CONSTRAINT "club_voucher_order_space_package_lines_voucher_order_id_fkey" FOREIGN KEY ("voucher_order_id") REFERENCES "club_voucher_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "club_voucher_order_space_package_space_types" ADD CONSTRAINT "club_voucher_order_space_package_space_types_voucher_order_fkey" FOREIGN KEY ("voucher_order_id") REFERENCES "club_voucher_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 3) 空间会话套餐锁定字段、履约行与人员分配、开台幂等
ALTER TABLE "space_sessions" ADD COLUMN     "package_cost_fen" INTEGER,
ADD COLUMN     "package_hourly_rate_fen" INTEGER,
ADD COLUMN     "package_included_minutes" INTEGER,
ADD COLUMN     "package_name_snapshot" VARCHAR(100),
ADD COLUMN     "package_paid_amount_fen" INTEGER,
ADD COLUMN     "package_space_policy" VARCHAR(32),
ADD COLUMN     "voucher_order_id" INTEGER;
CREATE UNIQUE INDEX "space_sessions_voucher_order_id_key" ON "space_sessions"("voucher_order_id");
ALTER TABLE "space_sessions" ADD CONSTRAINT "space_sessions_voucher_order_id_fkey" FOREIGN KEY ("voucher_order_id") REFERENCES "club_voucher_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "space_session_package_items" (
    "id" SERIAL NOT NULL,
    "session_id" INTEGER NOT NULL,
    "voucher_order_space_line_id" INTEGER NOT NULL,
    "kind" VARCHAR(16) NOT NULL,
    "product_id" INTEGER,
    "product_name_snapshot" VARCHAR(100) NOT NULL,
    "unit_snapshot" VARCHAR(20),
    "total_quantity" INTEGER NOT NULL,
    "unit_price_fen" INTEGER NOT NULL,
    "unit_cost_fen" INTEGER,
    "service_minutes" INTEGER,
    "commission_service_id" INTEGER,
    "commission_service_name_snapshot" VARCHAR(100),
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "space_session_package_items_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "idx_space_session_package_items_session_sort" ON "space_session_package_items"("session_id", "sort_order");
CREATE UNIQUE INDEX "uq_space_session_package_items_session_line" ON "space_session_package_items"("session_id", "voucher_order_space_line_id");
ALTER TABLE "space_session_package_items" ADD CONSTRAINT "space_session_package_items_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "space_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "space_session_package_items" ADD CONSTRAINT "space_session_package_items_voucher_order_space_line_id_fkey" FOREIGN KEY ("voucher_order_space_line_id") REFERENCES "club_voucher_order_space_package_lines"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "space_session_package_service_assignments" (
    "id" SERIAL NOT NULL,
    "package_item_id" INTEGER NOT NULL,
    "technician_id" INTEGER NOT NULL,
    "technician_name_snapshot" VARCHAR(100),
    "times" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "space_session_package_service_assignments_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "uq_space_session_package_assignments_item_tech" ON "space_session_package_service_assignments"("package_item_id", "technician_id");
ALTER TABLE "space_session_package_service_assignments" ADD CONSTRAINT "space_session_package_service_assignments_package_item_id_fkey" FOREIGN KEY ("package_item_id") REFERENCES "space_session_package_items"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "space_session_open_idempotencies" (
    "id" SERIAL NOT NULL,
    "store_id" INTEGER NOT NULL,
    "idempotency_key" VARCHAR(128) NOT NULL,
    "request_hash" VARCHAR(64) NOT NULL,
    "session_id" INTEGER NOT NULL,
    "response_snapshot" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "space_session_open_idempotencies_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "idx_space_session_open_idempotency_session" ON "space_session_open_idempotencies"("session_id");
CREATE UNIQUE INDEX "uq_space_session_open_idempotency_store_key" ON "space_session_open_idempotencies"("store_id", "idempotency_key");
