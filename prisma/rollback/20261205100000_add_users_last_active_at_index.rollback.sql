/* 回滚：Pulse 首页在线统计新增的 users.last_active_at 索引 */
DROP INDEX IF EXISTS "idx_users_last_active_at";
