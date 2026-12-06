/* 回滚：Pulse 平台级聚合新增的两条索引 */
DROP INDEX IF EXISTS "idx_store_membership_orders_status_created_at";
DROP INDEX IF EXISTS "idx_store_partners_status_deleted_at";
