-- 1) 结算幂等键：服务购买单（SV）的支付状态存在 Redis 草稿里，
--    「DB 事务已提交 → 写 Redis 状态」之间进程重启/Redis 失败后重试会重复落账。
--    消费流水补 order_no 并由唯一索引兜底：第二次插入直接回滚整笔结算，
--    不再二次扣储值余额 / 扣库存 / 发积分。
ALTER TABLE "marketing_consumptions" ADD COLUMN "order_no" VARCHAR(64);

COMMENT ON COLUMN "marketing_consumptions"."order_no" IS
    '结算幂等键：订单来源流水写入订单号；POS 手工录入与历史数据为空';

-- NULL 表示非订单来源，PostgreSQL 唯一索引允许多个 NULL，不影响既有写入。
CREATE UNIQUE INDEX "uq_marketing_consumptions_order_no"
    ON "marketing_consumptions"("order_no")
    WHERE "order_no" IS NOT NULL;

-- 2) 中断退款补偿的批次轮转：原实现按 updated_at 升序取最早一批，
--    而 processing / ABNORMAL / 查单失败都不会写库，updated_at 不变，
--    同一批异常单每轮都被重新选中，batchSize 被长期占满，后面的订单永远轮不到。
--    改为按「最近一次尝试时间」升序（NULL 优先）轮转。
ALTER TABLE "club_voucher_orders"
    ADD COLUMN "refund_reconcile_attempted_at" TIMESTAMP(3),
    ADD COLUMN "refund_reconcile_attempts" INTEGER NOT NULL DEFAULT 0;

COMMENT ON COLUMN "club_voucher_orders"."refund_reconcile_attempted_at" IS
    '中断退款补偿最近一次尝试时间：为空表示尚未尝试（优先扫描），用于批次轮转';

COMMENT ON COLUMN "club_voucher_orders"."refund_reconcile_attempts" IS
    '中断退款补偿已尝试次数：仅用于排查与告警文案，不作为停止扫描的依据';
