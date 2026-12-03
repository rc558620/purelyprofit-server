-- 积分预占：团购券建单时就把「积分抵扣」从顾客账户原子扣掉（与库存预留同口径）。
--
-- 改造前积分要等微信支付落账时才扣，两笔未支付订单可以各自用同一份积分算价：
-- 第二笔付钱后落账因积分不足回滚，钱收了却拿不到券。
-- 现在建单即预占，第二笔在建单阶段就会被「积分不足」挡下（整单回滚，不占库存/额度）。
ALTER TABLE "club_voucher_orders"
    ADD COLUMN "points_reserved_at" TIMESTAMP(3);

COMMENT ON COLUMN "club_voucher_orders"."points_reserved_at" IS
    '积分预占时间：非空表示建单时已扣减积分，落账不再扣、关闭/失败时按此返还';
