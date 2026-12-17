/* 回滚：餐饮固定套餐团购券数据模型（20261215164000_add_catering_voucher_package_model）
 *
 * 执行前确认：
 * 1. 先停止新套餐上架/新券销售并回滚应用代码，确认没有新核销写入；保留已售券仍由旧逻辑处理。
 * 2. 本脚本会删除套餐版本、订单快照与核销撤销审计表及关联列，属于破坏性清理；
 *    若只需回滚应用代码，增量列/表对旧代码兼容，可先不执行本脚本，备份确认后再择机清理。
 * 3. ManualEntrySourceChannel 的 'chunlibao' 枚举值无法用 DROP VALUE 回退，
 *    旧代码不感知额外枚举值；确认无该渠道数据后如必须彻底移除，需离线重建枚举类型（本脚本不强制）。
 *
 * 执行方式示例（低峰、事务内）：
 *   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -1 -f prisma/rollback/20261215164000_add_catering_voucher_package_model.rollback.sql
 */

-- 1) 先移除现有表上的新增 CHECK 与外键，避免后续删表/删列产生依赖阻塞
ALTER TABLE "club_voucher_orders"
    DROP CONSTRAINT IF EXISTS "chk_club_voucher_orders_usage_binding_mutex",
    DROP CONSTRAINT IF EXISTS "chk_club_voucher_orders_scan_binding_usage",
    DROP CONSTRAINT IF EXISTS "chk_club_voucher_orders_session_binding_usage",
    DROP CONSTRAINT IF EXISTS "chk_club_voucher_orders_scan_binding_used",
    DROP CONSTRAINT IF EXISTS "club_voucher_orders_package_version_id_fkey",
    DROP CONSTRAINT IF EXISTS "club_voucher_orders_used_scan_order_id_fkey";

ALTER TABLE "sale_orders"
    DROP CONSTRAINT IF EXISTS "sale_orders_voucher_order_id_fkey";

-- 2) 删除新增的表（先子表后父表；表上索引随表一起删除）
DROP TABLE IF EXISTS "club_voucher_order_package_item_specs";
DROP TABLE IF EXISTS "club_voucher_order_package_items";
DROP TABLE IF EXISTS "club_voucher_order_revocations";

DROP TABLE IF EXISTS "marketing_product_package_item_specs";
DROP TABLE IF EXISTS "marketing_product_package_items";
DROP TABLE IF EXISTS "marketing_product_package_versions";

-- 3) 删除既有表上新增列（关联索引随列删除）
ALTER TABLE "club_voucher_orders"
    DROP COLUMN IF EXISTS "package_name",
    DROP COLUMN IF EXISTS "package_version",
    DROP COLUMN IF EXISTS "package_version_id",
    DROP COLUMN IF EXISTS "pricing_basis_snapshot",
    DROP COLUMN IF EXISTS "rights_description",
    DROP COLUMN IF EXISTS "usage",
    DROP COLUMN IF EXISTS "used_by_staff_id",
    DROP COLUMN IF EXISTS "used_by_staff_name",
    DROP COLUMN IF EXISTS "used_by_staff_role",
    DROP COLUMN IF EXISTS "used_scan_order_id",
    DROP COLUMN IF EXISTS "valid_days_snapshot";

ALTER TABLE "marketing_products"
    DROP COLUMN IF EXISTS "package_version",
    DROP COLUMN IF EXISTS "usage";

ALTER TABLE "sale_orders"
    DROP COLUMN IF EXISTS "voucher_order_id",
    DROP COLUMN IF EXISTS "voucher_order_no";

-- 4) 删除新增枚举类型（chunlibao 枚举值保留兼容说明见文件头）
DROP TYPE IF EXISTS "VoucherUsage";
