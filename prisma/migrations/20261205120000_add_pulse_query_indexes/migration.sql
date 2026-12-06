/* ── Pulse 高频查询索引补位 ────────────────────────────────────────────────
 *
 * 1) store_partners (store_id, status, reviewed_at DESC, id DESC)
 *    查询形态：增长中心 / 会员列表取「最新已通过合伙人」
 *      WHERE store_id = ? AND status = 'approved' AND deleted_at IS NULL
 *      ORDER BY reviewed_at DESC, id DESC LIMIT 1
 *    现有 [store_id, status, updated_at] 无法为 reviewed_at 排序提供有序输入，
 *    规划器只能取出该店全部 approved 行再排序。
 *
 * 2) store_membership_promo_records (store_id, has_charged, charged_at)
 *    / (partner_id, has_charged, charged_at)
 *    查询形态：推广详情按成交区间下推后
 *      WHERE store_id = ? AND has_charged = true AND charged_at BETWEEN ...
 *    现有 [store_id, has_charged, registered_at] / [partner_id, registered_at]
 *    缺少 charged_at，区间过滤只能回表。
 *
 * 3) store_partner_applications (status, created_at DESC, id DESC)
 *    查询形态：平台级申请列表（开发者视角无 store_id 条件）
 *      WHERE status = ? ORDER BY created_at DESC, id DESC
 *    现有索引均以 store_id 为前导。
 *
 * 4) store_membership_orders (store_id, status, payment_channel, created_at DESC, id DESC)
 *    查询形态：会员列表 / 会员记录页区分「真实充值」与「后台赠送」
 *      WHERE store_id IN (...) AND status = 'paid' AND payment_channel = 'wechat'
 *      ORDER BY created_at DESC, id DESC
 *    现有 [store_id, status, created_at] 缺 payment_channel，只能回表过滤。
 *
 * 5) trigram：Pulse 侧关键词搜索全部是 ILIKE '%kw%'
 *    （会员管理 keyword、积分 / 纯利豆流水 description）。
 *    现有 trgm 只覆盖 members / marketing_customers，stores / users 无。
 *
 * 写放大评估：以上表均为低频写入（合伙人审批、会员订单、申请提交），
 * 读取侧是首页 / 增长中心 / 会员列表的周期性聚合，收益大于维护成本。
 *
 * 上线提示：表规模较大时可改在低峰执行；如需零阻塞，手工改用
 * CREATE INDEX CONCURRENTLY 后跳过本迁移（Prisma migrate 在事务内执行，
 * CONCURRENTLY 不能运行在事务中）。
 * 回滚见 prisma/rollback/20261205120000_add_pulse_query_indexes.rollback.sql
 */

CREATE INDEX IF NOT EXISTS "idx_store_partners_store_status_reviewed_at"
  ON "store_partners" ("store_id", "status", "reviewed_at" DESC, "id" DESC);

CREATE INDEX IF NOT EXISTS "idx_store_membership_promo_records_store_charged_at"
  ON "store_membership_promo_records" ("store_id", "has_charged", "charged_at");

CREATE INDEX IF NOT EXISTS "idx_store_membership_promo_records_partner_charged_at"
  ON "store_membership_promo_records" ("partner_id", "has_charged", "charged_at");

CREATE INDEX IF NOT EXISTS "idx_store_membership_promo_records_charged_amount"
  ON "store_membership_promo_records" ("charged_amount")
  WHERE "has_charged" = true;

CREATE INDEX IF NOT EXISTS "idx_store_partner_applications_status_created_at"
  ON "store_partner_applications" ("status", "created_at" DESC, "id" DESC);

CREATE INDEX IF NOT EXISTS "idx_store_membership_orders_store_status_channel_created_at"
  ON "store_membership_orders" ("store_id", "status", "payment_channel", "created_at" DESC, "id" DESC);

CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX IF NOT EXISTS "idx_stores_name_trgm"
  ON "stores" USING GIN ("name" gin_trgm_ops);

CREATE INDEX IF NOT EXISTS "idx_stores_contact_phone_trgm"
  ON "stores" USING GIN ("contact_phone" gin_trgm_ops);

CREATE INDEX IF NOT EXISTS "idx_users_name_trgm"
  ON "users" USING GIN ("name" gin_trgm_ops);

CREATE INDEX IF NOT EXISTS "idx_users_real_name_trgm"
  ON "users" USING GIN ("real_name" gin_trgm_ops);

CREATE INDEX IF NOT EXISTS "idx_users_email_trgm"
  ON "users" USING GIN ("email" gin_trgm_ops);

CREATE INDEX IF NOT EXISTS "idx_store_membership_points_logs_description_trgm"
  ON "store_membership_points_logs" USING GIN ("description" gin_trgm_ops);

CREATE INDEX IF NOT EXISTS "idx_store_partner_bean_logs_description_trgm"
  ON "store_partner_bean_logs" USING GIN ("description" gin_trgm_ops);
