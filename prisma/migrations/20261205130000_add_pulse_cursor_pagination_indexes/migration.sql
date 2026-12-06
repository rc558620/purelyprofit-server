/* ── 游标分页复合索引补齐 ──────────────────────────────────────────────────
 *
 * 背景：Pulse / 商家端的流水与提现列表统一用「(created_at, id) 倒序游标」分页，
 * 查询形态固定为
 *   WHERE <前导列> AND (created_at, id) < (cursor_created_at, cursor_id)
 *   ORDER BY created_at DESC, id DESC LIMIT N
 * 现有索引都只有 (前导列, created_at)，缺 id 第二排序键：同秒多行时
 * 规划器只能取回该秒全部行再做增量排序，深分页时排序行数随同秒并发增长。
 *
 * 1) store_membership_points_logs (store_id, created_at DESC, id DESC)
 *    查询形态：门店级积分明细（GET /membership/points-logs）
 * 2) store_partner_bean_logs (store_id, created_at DESC, id DESC)
 *    查询形态：门店级纯利豆明细
 * 3) partner_withdrawals (store_id, applied_at DESC, id DESC)
 *    / (status, applied_at DESC, id DESC)
 *    查询形态：门店端提现列表（store_id + 可选 status）、平台级提现审核列表（status）
 * 4) sms_wallet_logs (store_id, type, created_at DESC, id DESC)
 *    查询形态：短信钱包流水（store_id + 可选 type 过滤）
 * 5) store_membership_orders (status, created_at DESC, id DESC)
 *    查询形态：平台级营收明细（不带 store_id 前导），工程里已有
 *    (status, created_at) 但缺 id 兜底
 *
 * 写放大评估：以上表均以「按门店追加流水」为主，单店写入量很低；
 * 读取侧是商家端 / Pulse 的高频列表，收益大于索引维护成本。
 *
 * 上线提示：Prisma migrate 在事务内执行，`CREATE INDEX CONCURRENTLY`
 * 不能直接在迁移里用。表规模较大时可在低峰手工零阻塞执行：
 *   CREATE INDEX CONCURRENTLY IF NOT EXISTS "<name>" ON "<table>" (...);
 * 再跳过本迁移（或执行后将迁移标记为已应用）。
 * 回滚见 prisma/rollback/20261205130000_add_pulse_cursor_pagination_indexes.rollback.sql
 */

CREATE INDEX IF NOT EXISTS "idx_store_membership_points_logs_store_created_id"
  ON "store_membership_points_logs" ("store_id", "created_at" DESC, "id" DESC);

CREATE INDEX IF NOT EXISTS "idx_store_partner_bean_logs_store_created_id"
  ON "store_partner_bean_logs" ("store_id", "created_at" DESC, "id" DESC);

CREATE INDEX IF NOT EXISTS "idx_partner_withdrawals_store_applied_id"
  ON "partner_withdrawals" ("store_id", "applied_at" DESC, "id" DESC);

CREATE INDEX IF NOT EXISTS "idx_partner_withdrawals_status_applied_id"
  ON "partner_withdrawals" ("status", "applied_at" DESC, "id" DESC);

CREATE INDEX IF NOT EXISTS "idx_sms_wallet_logs_store_type_created_id"
  ON "sms_wallet_logs" ("store_id", "type", "created_at" DESC, "id" DESC);

CREATE INDEX IF NOT EXISTS "idx_store_membership_orders_status_created_id"
  ON "store_membership_orders" ("status", "created_at" DESC, "id" DESC);
