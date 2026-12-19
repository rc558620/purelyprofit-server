-- 团购券下单幂等意图表：把「旧意图是否已终止 / 已建单」持久化到数据库，
-- 让终止旧意图与创建新单通过同一条幂等记录互斥。
-- 不再依赖 Redis 终止标记（Redis 淘汰后旧余额请求仍可能继续扣款）；
-- 建单事务与终止事务更新同一条记录，持锁保证旧单库存预占处理完才放行新单。
CREATE TABLE "club_voucher_order_intents" (
    "id" SERIAL NOT NULL,
    "user_id" INTEGER NOT NULL,
    "idempotency_key" VARCHAR(128) NOT NULL,
    "status" VARCHAR(20) NOT NULL DEFAULT 'active',
    "order_no" VARCHAR(64),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "club_voucher_order_intents_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "uq_club_voucher_order_intents_user_key" ON "club_voucher_order_intents"("user_id", "idempotency_key");

CREATE INDEX "idx_club_voucher_order_intents_status_updated" ON "club_voucher_order_intents"("status", "updated_at");
