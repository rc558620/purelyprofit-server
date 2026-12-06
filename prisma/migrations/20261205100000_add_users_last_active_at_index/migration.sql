/* ── Pulse 首页在线统计：users.last_active_at 范围扫描索引 ─────────────────
 *
 * 查询形态（src/purely-pulse/dashboard/dashboard-home.query.ts: queryOnlineActivity）：
 *   SELECT last_active_at, email FROM users
 *   WHERE last_active_at >= $1
 *
 * 该查询在首页缓存（TTL 30s / 10s 后台刷新）每次重建时执行，窗口最远取「昨日 0 点」，
 * 原先没有索引，只能顺序扫描整张 users（商家账号 + C 端会员账号共表），
 * 用户量增长后是全站最先退化的读取路径。
 *
 * 写放大评估：last_active_at 由 JWT 鉴权在节流窗口（5 分钟）内最多写一次，
 * 且只更新自身行，索引维护成本远低于读取收益。
 *
 * 上线提示：users 规模较大时可在低峰执行；如需零阻塞，手工改用
 * CREATE INDEX CONCURRENTLY 后跳过本迁移（Prisma migrate 在事务内执行迁移，
 * CONCURRENTLY 不能运行在事务中）：
 *   CREATE INDEX CONCURRENTLY IF NOT EXISTS "idx_users_last_active_at"
 *     ON "users"("last_active_at");
 * 回滚见 prisma/rollback/20261205100000_add_users_last_active_at_index.rollback.sql
 */

CREATE INDEX IF NOT EXISTS "idx_users_last_active_at" ON "users"("last_active_at");
