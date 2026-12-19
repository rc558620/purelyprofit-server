-- 回滚：删除团购券下单幂等意图表（仅在确认终止旧意图能力不再使用且无需保留意图记录时执行）
DROP TABLE IF EXISTS "club_voucher_order_intents";
