-- 购卡订单持久化已分配的微信预下单尝试单号，消除 Redis 尝试集合 15 分钟过期/重启后
-- 漏查、漏关微信预下单以及尝试序号归零复用旧单号的资金风险。
-- 兼容策略：纯增量加列，历史订单默认空数组（代码侧仍会合并 Redis 现存集合与基准单号兜底），无需回填。
-- 回滚脚本：prisma/rollback/20261227090000_add_member_card_order_prepay_attempt_nos.rollback.sql。

-- AlterTable
ALTER TABLE "member_card_orders"
  ADD COLUMN "prepay_attempt_nos" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
