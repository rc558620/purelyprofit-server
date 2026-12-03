-- 团购券库存预留：建单时原子扣减库存并记录预留量，落账时消费预留，
-- 未支付超时由过期任务回补。解决「建单只做只读库存校验、支付后才扣库存」
-- 导致的并发超卖：最后一个库存被两人同时付款，后一笔钱付了却拿不到券。
ALTER TABLE "club_voucher_orders"
    ADD COLUMN "stock_reserved_quantity" INTEGER NOT NULL DEFAULT 0;

COMMENT ON COLUMN "club_voucher_orders"."stock_reserved_quantity" IS
    '建单时已原子预留的库存数量：落账消费，未支付超时回补';
