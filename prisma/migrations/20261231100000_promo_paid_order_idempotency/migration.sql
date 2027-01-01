-- 推广成交认领绑定真实会员订单 ID：唯一约束防止并发/历史重复记录把同一笔订单重复记为首充，
-- charged_at 口径改由代码写入订单真实支付时间 paid_at（本迁移不改写历史数据，避免锁表与误回填）。
-- 回滚脚本：prisma/rollback/20261231100000_promo_paid_order_idempotency.rollback.sql。

-- AlterTable
ALTER TABLE "store_membership_promo_records"
  ADD COLUMN "paid_order_id" INTEGER;

-- CreateIndex（与 Prisma @unique 默认命名保持一致，PostgreSQL 唯一索引允许多个 NULL）
CREATE UNIQUE INDEX "store_membership_promo_records_paid_order_id_key"
  ON "store_membership_promo_records"("paid_order_id");
