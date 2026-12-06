/* 回滚：游标分页复合索引补齐 */
DROP INDEX IF EXISTS "idx_store_membership_points_logs_store_created_id";
DROP INDEX IF EXISTS "idx_store_partner_bean_logs_store_created_id";
DROP INDEX IF EXISTS "idx_partner_withdrawals_store_applied_id";
DROP INDEX IF EXISTS "idx_partner_withdrawals_status_applied_id";
DROP INDEX IF EXISTS "idx_sms_wallet_logs_store_type_created_id";
DROP INDEX IF EXISTS "idx_store_membership_orders_status_created_id";
