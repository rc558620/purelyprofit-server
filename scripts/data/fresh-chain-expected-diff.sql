-- DropIndex
DROP INDEX "finance_account_records_counterpart_trgm_idx";

-- DropIndex
DROP INDEX "finance_account_records_note_trgm_idx";

-- DropIndex
DROP INDEX "finance_reconciliation_records_counterpart_trgm_idx";

-- DropIndex
DROP INDEX "finance_reconciliation_records_note_trgm_idx";

-- DropIndex
DROP INDEX "idx_inventory_adjustment_logs_product_name_trgm";

-- DropIndex
DROP INDEX "marketing_products_name_trgm_idx";

-- DropIndex
DROP INDEX "marketing_promotions_store_daily_check_in_uniq";

-- DropIndex
DROP INDEX "products_category_trgm_idx";

-- DropIndex
DROP INDEX "products_code_trgm_idx";

-- DropIndex
DROP INDEX "products_name_trgm_idx";

-- DropIndex
DROP INDEX "sale_order_items_store_id_order_id_idx";

-- DropIndex
DROP INDEX "uq_scan_order_refund_task_active";

-- DropIndex
DROP INDEX "idx_service_calls_store_open";

-- DropIndex
DROP INDEX "uq_service_calls_club_user_store_type_open";

-- DropIndex
DROP INDEX "idx_space_sessions_guest_name_trgm";

-- DropTable
DROP TABLE "sale_order_items_archive";

-- CreateIndex
CREATE INDEX "sale_order_items_store_id_order_id_idx" ON "sale_order_items"("store_id", "order_id") WHERE (product_name NOT IN ('预付抵扣', '预付款', '续费抵扣'));

-- CreateIndex
CREATE UNIQUE INDEX "uq_scan_order_refund_task_active" ON "scan_order_refund_tasks"("order_id") WHERE ("status" IN ('pending', 'refunding', 'manual_pending'));

-- CreateIndex
CREATE INDEX "idx_service_calls_store_open" ON "service_calls"("store_id", "status", "requested_at") WHERE ("status" IN ('pending', 'processing'));

-- CreateIndex
CREATE UNIQUE INDEX "uq_service_calls_club_user_store_type_open" ON "service_calls"("club_user_id", "store_id", "type") WHERE ("status" IN ('pending', 'processing'));

-- RenameIndex
ALTER INDEX "idx_sms_recharge_orders_pay_mode" RENAME TO "sms_recharge_orders_pay_mode_created_at_idx";

-- RenameIndex
ALTER INDEX "idx_sms_wallet_logs_pay_mode" RENAME TO "sms_wallet_logs_pay_mode_created_at_idx";

