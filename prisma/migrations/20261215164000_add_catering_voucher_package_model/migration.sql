-- 餐饮固定套餐团购券：用途、套餐模板版本/明细、购券快照、核销绑定与撤销审计。
--
-- 兼容与上线策略：
-- 1. 全部为增量变更：既有 jsonb/varchar 列均为可空，新增 usage/package_version 带常量默认值，
--    PG 11+ 走元数据加列；历史营销商品与历史团购券全部自动落为 space（原空间团购语义），
--    历史未支付/已支付券无需回填、不改变状态与既有字段。
-- 2. ManualEntrySourceChannel 只扩枚举值 chunlibao，不改写任何行；迁移内不使用新枚举值，
--    避免同事务使用 ADD VALUE 的限制。
-- 3. 模板明细对菜单商品/规格选项使用 ON DELETE RESTRICT：硬删菜单菜品/规格会被数据库拦住；
--    软删由应用层拦截，历史券已冻结快照不依赖现售模板。
-- 4. 购券订单核销绑定使用独立 used_scan_order_id（唯一索引）与 used_session_id 互斥，
--    并用 CHECK 约束兜底；不改动空间开台的 used_session_id 字段语义。
-- 5. 回滚脚本：prisma/rollback/20261215164000_add_catering_voucher_package_model.rollback.sql。
--    除非确认新能力已下线且无需保留新快照/审计数据，否则优先保留增量结构与新增表。

-- CreateEnum
CREATE TYPE "VoucherUsage" AS ENUM ('space', 'scan_ordering');

-- AlterEnum
ALTER TYPE "ManualEntrySourceChannel" ADD VALUE IF NOT EXISTS 'chunlibao';

-- AlterTable
ALTER TABLE "club_voucher_orders" ADD COLUMN     "package_name" VARCHAR(100),
ADD COLUMN     "package_version" INTEGER,
ADD COLUMN     "package_version_id" INTEGER,
ADD COLUMN     "pricing_basis_snapshot" JSONB,
ADD COLUMN     "rights_description" TEXT,
ADD COLUMN     "usage" "VoucherUsage" NOT NULL DEFAULT 'space',
ADD COLUMN     "used_by_staff_id" INTEGER,
ADD COLUMN     "used_by_staff_name" VARCHAR(100),
ADD COLUMN     "used_by_staff_role" VARCHAR(20),
ADD COLUMN     "used_scan_order_id" INTEGER,
ADD COLUMN     "valid_days_snapshot" INTEGER;

COMMENT ON COLUMN "club_voucher_orders"."usage" IS
    '券用途：space=空间/非餐饮团购券（历史默认），scan_ordering=餐饮扫码点餐固定套餐券';
COMMENT ON COLUMN "club_voucher_orders"."package_version_id" IS
    '购券时引用的套餐模板版本 ID（历史券/非套餐券为空；FK Restrict 保护已售券追溯）';
COMMENT ON COLUMN "club_voucher_orders"."package_version" IS
    '购券时冻结的套餐模板版本号';
COMMENT ON COLUMN "club_voucher_orders"."package_name" IS
    '购券时冻结的套餐名称快照';
COMMENT ON COLUMN "club_voucher_orders"."rights_description" IS
    '购券时冻结的套餐权益说明快照';
COMMENT ON COLUMN "club_voucher_orders"."valid_days_snapshot" IS
    '购券时冻结的有效期规则（有效天数；付款成功按此生成 expires_at）';
COMMENT ON COLUMN "club_voucher_orders"."pricing_basis_snapshot" IS
    '购券时冻结的定价依据快照（售价/划线价/成本价/折扣/积分等）';
COMMENT ON COLUMN "club_voucher_orders"."used_scan_order_id" IS
    '餐饮核销绑定的扫码点餐单 ID（唯一；与 used_session_id 互斥）';
COMMENT ON COLUMN "club_voucher_orders"."used_by_staff_id" IS
    '核销经办员工 ID（餐饮核销/店员操作；用户自核销看 verify_at）';
COMMENT ON COLUMN "club_voucher_orders"."used_by_staff_name" IS
    '核销经办员工姓名快照';
COMMENT ON COLUMN "club_voucher_orders"."used_by_staff_role" IS
    '核销经办员工角色快照（owner=主账号/manager=店长/staff=收银员）';

-- AlterTable
ALTER TABLE "marketing_products" ADD COLUMN     "package_version" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "usage" "VoucherUsage" NOT NULL DEFAULT 'space';

COMMENT ON COLUMN "marketing_products"."usage" IS
    '券用途：space=空间/非餐饮团购券（历史默认），scan_ordering=餐饮扫码点餐固定套餐券';
COMMENT ON COLUMN "marketing_products"."package_version" IS
    '当前套餐模板版本（0=未配置固定套餐；保存套餐/定价生成新版本）';

-- AlterTable
ALTER TABLE "sale_orders" ADD COLUMN     "voucher_order_id" INTEGER,
ADD COLUMN     "voucher_order_no" VARCHAR(64);

COMMENT ON COLUMN "sale_orders"."voucher_order_id" IS
    '纯利宝固定套餐核销关联的购券订单 ID（仅券核销履约单有值）';
COMMENT ON COLUMN "sale_orders"."voucher_order_no" IS
    '纯利宝固定套餐核销关联的购券订单号快照';

-- CreateTable
CREATE TABLE "club_voucher_order_package_items" (
    "id" SERIAL NOT NULL,
    "voucher_order_id" INTEGER NOT NULL,
    "menu_product_id" INTEGER NOT NULL,
    "menu_product_name_snapshot" VARCHAR(100) NOT NULL,
    "category_name_snapshot" VARCHAR(100),
    "image_url_snapshot" VARCHAR(500),
    "quantity_per_pack" INTEGER NOT NULL,
    "purchase_quantity" INTEGER NOT NULL,
    "total_quantity" INTEGER NOT NULL,
    "base_price_fen" INTEGER NOT NULL,
    "spec_extra_amount_fen" INTEGER NOT NULL DEFAULT 0,
    "unit_original_price_fen" INTEGER NOT NULL,
    "line_original_amount_fen" INTEGER NOT NULL,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "club_voucher_order_package_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "club_voucher_order_package_item_specs" (
    "id" SERIAL NOT NULL,
    "order_package_item_id" INTEGER NOT NULL,
    "spec_option_id" INTEGER NOT NULL,
    "spec_group_name_snapshot" VARCHAR(100),
    "spec_option_name_snapshot" VARCHAR(100) NOT NULL,
    "extra_price_fen" INTEGER NOT NULL DEFAULT 0,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "club_voucher_order_package_item_specs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "club_voucher_order_revocations" (
    "id" SERIAL NOT NULL,
    "store_id" INTEGER NOT NULL,
    "voucher_order_id" INTEGER NOT NULL,
    "voucher_order_no_snapshot" VARCHAR(64),
    "scan_order_id" INTEGER,
    "scan_order_no_snapshot" VARCHAR(64),
    "reason" VARCHAR(64) NOT NULL,
    "dedupe_key" VARCHAR(160),
    "previous_status" "ClubVoucherOrderStatus",
    "next_status" "ClubVoucherOrderStatus",
    "voucher_restored" BOOLEAN NOT NULL DEFAULT false,
    "refund_no" VARCHAR(64),
    "operator_type" VARCHAR(20) NOT NULL DEFAULT 'system',
    "operator_staff_id" INTEGER,
    "operator_name" VARCHAR(100),
    "operator_role" VARCHAR(20),
    "snapshot" JSONB,
    "occurred_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "club_voucher_order_revocations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "marketing_product_package_versions" (
    "id" SERIAL NOT NULL,
    "product_id" INTEGER NOT NULL,
    "version" INTEGER NOT NULL,
    "usage" "VoucherUsage" NOT NULL DEFAULT 'space',
    "package_name" VARCHAR(100) NOT NULL,
    "rights_description" TEXT,
    "person_count" INTEGER,
    "valid_days" INTEGER,
    "original_amount_fen" INTEGER NOT NULL DEFAULT 0,
    "pricing_basis" JSONB,
    "created_by_staff_id" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "marketing_product_package_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "marketing_product_package_items" (
    "id" SERIAL NOT NULL,
    "version_id" INTEGER NOT NULL,
    "menu_product_id" INTEGER NOT NULL,
    "menu_product_name_snapshot" VARCHAR(100) NOT NULL,
    "category_name_snapshot" VARCHAR(100),
    "spec_signature" VARCHAR(128) NOT NULL DEFAULT '',
    "quantity" INTEGER NOT NULL,
    "base_price_fen" INTEGER NOT NULL,
    "spec_extra_amount_fen" INTEGER NOT NULL DEFAULT 0,
    "unit_price_fen" INTEGER NOT NULL,
    "line_amount_fen" INTEGER NOT NULL,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "marketing_product_package_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "marketing_product_package_item_specs" (
    "id" SERIAL NOT NULL,
    "package_item_id" INTEGER NOT NULL,
    "spec_option_id" INTEGER NOT NULL,
    "spec_group_name_snapshot" VARCHAR(100),
    "spec_option_name_snapshot" VARCHAR(100) NOT NULL,
    "extra_price_fen" INTEGER NOT NULL DEFAULT 0,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "marketing_product_package_item_specs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "idx_club_voucher_order_pkg_items_order_sort" ON "club_voucher_order_package_items"("voucher_order_id", "sort_order");

-- CreateIndex
CREATE INDEX "idx_club_voucher_order_pkg_item_specs_item_sort" ON "club_voucher_order_package_item_specs"("order_package_item_id", "sort_order");

-- CreateIndex
CREATE INDEX "idx_club_voucher_order_revocations_order_time" ON "club_voucher_order_revocations"("voucher_order_id", "occurred_at" DESC);

-- CreateIndex
CREATE INDEX "idx_club_voucher_order_revocations_scan_order" ON "club_voucher_order_revocations"("scan_order_id");

-- CreateIndex
CREATE INDEX "idx_club_voucher_order_revocations_store_time" ON "club_voucher_order_revocations"("store_id", "occurred_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "uq_club_voucher_order_revocations_dedupe" ON "club_voucher_order_revocations"("dedupe_key");

-- CreateIndex
CREATE UNIQUE INDEX "uq_marketing_package_versions_product_version" ON "marketing_product_package_versions"("product_id", "version");

-- CreateIndex
CREATE INDEX "idx_marketing_package_items_version_sort" ON "marketing_product_package_items"("version_id", "sort_order");

-- CreateIndex
CREATE INDEX "idx_marketing_package_items_menu_product" ON "marketing_product_package_items"("menu_product_id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_marketing_package_items_version_menu_spec" ON "marketing_product_package_items"("version_id", "menu_product_id", "spec_signature");

-- CreateIndex
CREATE INDEX "idx_marketing_package_item_specs_spec_option" ON "marketing_product_package_item_specs"("spec_option_id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_marketing_package_item_specs_item_option" ON "marketing_product_package_item_specs"("package_item_id", "spec_option_id");

-- CreateIndex
CREATE INDEX "club_voucher_orders_store_usage_status_created_idx" ON "club_voucher_orders"("store_id", "usage", "status", "created_at" DESC);

-- CreateIndex
CREATE INDEX "idx_club_voucher_orders_package_version" ON "club_voucher_orders"("package_version_id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_club_voucher_orders_used_scan_order_id" ON "club_voucher_orders"("used_scan_order_id");

-- CreateIndex
CREATE INDEX "marketing_products_store_usage_type_active_id_idx" ON "marketing_products"("store_id", "usage", "type", "is_active", "id");

-- CreateIndex
CREATE INDEX "marketing_products_store_usage_type_active_category_id_idx" ON "marketing_products"("store_id", "usage", "type", "is_active", "category_id", "id");

-- CreateIndex
CREATE INDEX "idx_sale_orders_voucher_order" ON "sale_orders"("voucher_order_id");

-- AddForeignKey
ALTER TABLE "club_voucher_orders" ADD CONSTRAINT "club_voucher_orders_package_version_id_fkey" FOREIGN KEY ("package_version_id") REFERENCES "marketing_product_package_versions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "club_voucher_orders" ADD CONSTRAINT "club_voucher_orders_used_scan_order_id_fkey" FOREIGN KEY ("used_scan_order_id") REFERENCES "scan_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "club_voucher_order_package_items" ADD CONSTRAINT "club_voucher_order_package_items_voucher_order_id_fkey" FOREIGN KEY ("voucher_order_id") REFERENCES "club_voucher_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "club_voucher_order_package_item_specs" ADD CONSTRAINT "club_voucher_order_package_item_specs_order_package_item_i_fkey" FOREIGN KEY ("order_package_item_id") REFERENCES "club_voucher_order_package_items"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "club_voucher_order_revocations" ADD CONSTRAINT "club_voucher_order_revocations_voucher_order_id_fkey" FOREIGN KEY ("voucher_order_id") REFERENCES "club_voucher_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "marketing_product_package_versions" ADD CONSTRAINT "marketing_product_package_versions_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "marketing_products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "marketing_product_package_items" ADD CONSTRAINT "marketing_product_package_items_version_id_fkey" FOREIGN KEY ("version_id") REFERENCES "marketing_product_package_versions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "marketing_product_package_items" ADD CONSTRAINT "marketing_product_package_items_menu_product_id_fkey" FOREIGN KEY ("menu_product_id") REFERENCES "scan_ordering_menu_products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "marketing_product_package_item_specs" ADD CONSTRAINT "marketing_product_package_item_specs_package_item_id_fkey" FOREIGN KEY ("package_item_id") REFERENCES "marketing_product_package_items"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "marketing_product_package_item_specs" ADD CONSTRAINT "marketing_product_package_item_specs_spec_option_id_fkey" FOREIGN KEY ("spec_option_id") REFERENCES "scan_ordering_spec_options"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sale_orders" ADD CONSTRAINT "sale_orders_voucher_order_id_fkey" FOREIGN KEY ("voucher_order_id") REFERENCES "club_voucher_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- 数据一致性约束：空间会话与扫码点餐绑定互斥；绑定还须与用途、状态一致。
ALTER TABLE "club_voucher_orders"
    ADD CONSTRAINT "chk_club_voucher_orders_usage_binding_mutex"
        CHECK (NOT ("used_session_id" IS NOT NULL AND "used_scan_order_id" IS NOT NULL)),
    ADD CONSTRAINT "chk_club_voucher_orders_scan_binding_usage"
        CHECK ("used_scan_order_id" IS NULL OR "usage" = 'scan_ordering'::"VoucherUsage"),
    ADD CONSTRAINT "chk_club_voucher_orders_session_binding_usage"
        CHECK ("used_session_id" IS NULL OR "usage" = 'space'::"VoucherUsage"),
    ADD CONSTRAINT "chk_club_voucher_orders_scan_binding_used"
        CHECK ("used_scan_order_id" IS NULL OR "status" = 'used'::"ClubVoucherOrderStatus");

-- 套餐模板/快照行金额与数量约束：购物车式复用菜单价，禁止负价、零份数与跨行不一致。
ALTER TABLE "marketing_product_package_versions"
    ADD CONSTRAINT "chk_marketing_package_versions_amount"
        CHECK ("original_amount_fen" >= 0);

ALTER TABLE "marketing_product_package_items"
    ADD CONSTRAINT "chk_marketing_package_items_quantity"
        CHECK ("quantity" > 0),
    ADD CONSTRAINT "chk_marketing_package_items_amount"
        CHECK ("base_price_fen" >= 0 AND "unit_price_fen" >= 0 AND "line_amount_fen" >= 0),
    ADD CONSTRAINT "chk_marketing_package_items_price_math"
        CHECK ("unit_price_fen" = "base_price_fen" + "spec_extra_amount_fen"
            AND "line_amount_fen" = "unit_price_fen" * "quantity");

ALTER TABLE "club_voucher_order_package_items"
    ADD CONSTRAINT "chk_club_voucher_order_package_items_quantity"
        CHECK ("quantity_per_pack" > 0 AND "purchase_quantity" > 0 AND "total_quantity" > 0),
    ADD CONSTRAINT "chk_club_voucher_order_package_items_total_quantity"
        CHECK ("total_quantity" = "quantity_per_pack" * "purchase_quantity"),
    ADD CONSTRAINT "chk_club_voucher_order_package_items_amount"
        CHECK ("base_price_fen" >= 0 AND "unit_original_price_fen" >= 0 AND "line_original_amount_fen" >= 0),
    ADD CONSTRAINT "chk_club_voucher_order_package_items_price_math"
        CHECK ("unit_original_price_fen" = "base_price_fen" + "spec_extra_amount_fen"
            AND "line_original_amount_fen" = "unit_original_price_fen" * "total_quantity");
