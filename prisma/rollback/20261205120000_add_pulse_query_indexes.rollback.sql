/* 回滚：Pulse 高频查询索引补位 */
DROP INDEX IF EXISTS "idx_store_partners_store_status_reviewed_at";
DROP INDEX IF EXISTS "idx_store_membership_promo_records_store_charged_at";
DROP INDEX IF EXISTS "idx_store_membership_promo_records_partner_charged_at";
DROP INDEX IF EXISTS "idx_store_membership_promo_records_charged_amount";
DROP INDEX IF EXISTS "idx_store_partner_applications_status_created_at";
DROP INDEX IF EXISTS "idx_store_membership_orders_store_status_channel_created_at";

DROP INDEX IF EXISTS "idx_stores_name_trgm";
DROP INDEX IF EXISTS "idx_stores_contact_phone_trgm";
DROP INDEX IF EXISTS "idx_users_name_trgm";
DROP INDEX IF EXISTS "idx_users_real_name_trgm";
DROP INDEX IF EXISTS "idx_users_email_trgm";
DROP INDEX IF EXISTS "idx_store_membership_points_logs_description_trgm";
DROP INDEX IF EXISTS "idx_store_partner_bean_logs_description_trgm";
