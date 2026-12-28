-- 回滚：购卡订单预下单尝试单号列表（20261227090000_add_member_card_order_prepay_attempt_nos）
-- 仅在确认对应版本代码已回滚、不再读写该列后执行；历史微信侧已下发订单仍需先完成关单/对账。

ALTER TABLE "member_card_orders"
  DROP COLUMN IF EXISTS "prepay_attempt_nos";
