/* ── Pulse 平台级聚合：去掉 storeId 前导后的索引补位 ───────────────────────
 *
 * 背景：purely-pulse 的开发者视角聚合查询不带 storeId（跨全平台），
 * 而现有索引均以 store_id 为前导列，规划器只能退化为顺序扫描。
 *
 * 1) store_membership_orders (status, created_at)
 *    查询形态：首页营收分档 / 收入明细 / 环比区间
 *      WHERE status = 'paid' AND payment_channel <> 'gift' AND created_at BETWEEN ...
 *    现有 [store_id, status, created_at] 无法在无 store_id 条件时使用。
 *
 * 2) store_partners (status, deleted_at)
 *    查询形态：首页合伙人总览
 *      WHERE status = 'approved' AND deleted_at IS NULL  (三次 count)
 *    现有 [store_id, status, updated_at] 前导列缺失。
 *
 * 写放大评估：两张表均为低频写入（会员订单仅购买/续费时写入，合伙人仅审批/更新资料时写入），
 * 读取侧是 20~30s 刷新一次的首页聚合，收益大于索引维护成本。
 *
 * 上线提示：表规模较大时可改在低峰执行；如需零阻塞，手工改用
 * CREATE INDEX CONCURRENTLY 后跳过本迁移（Prisma migrate 在事务内执行，
 * CONCURRENTLY 不能运行在事务中）。
 * 回滚见 prisma/rollback/20261205110000_add_pulse_platform_scope_indexes.rollback.sql
 */

CREATE INDEX IF NOT EXISTS "idx_store_membership_orders_status_created_at"
  ON "store_membership_orders" ("status", "created_at");

CREATE INDEX IF NOT EXISTS "idx_store_partners_status_deleted_at"
  ON "store_partners" ("status", "deleted_at");
