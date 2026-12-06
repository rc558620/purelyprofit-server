-- AddColumn: activePartnerFlag
-- 首页 `activePartnerCount` 原先每次请求都做 storePartners JOIN stores JOIN membershipPromoRecords 的全量 count。
-- 物化到 `store_member_metrics.active_partner_flag` 后，首页只需 `SUM(active_partner_flag)` 即可。

ALTER TABLE "store_member_metrics"
  ADD COLUMN "active_partner_flag" INTEGER NOT NULL DEFAULT 0;

-- 回填：对已有至少一条已收费推广记录的门店置 1
UPDATE "store_member_metrics" smm
SET "active_partner_flag" = 1
WHERE EXISTS (
  SELECT 1
  FROM "store_partners" sp
  JOIN "stores" s ON s.id = sp.store_id
  JOIN "store_membership_promo_records" mpr ON mpr.store_id = s.id
  WHERE sp.store_id = smm.store_id
    AND sp.deleted_at IS NULL
    AND sp.status = 'approved'
    AND mpr.has_charged = true
);

-- 增量维护：推广记录首次收费时置 1（解封 / 退推广不会回退标记，保持幂等）
-- 由应用层在 `store_membership_promo_records.has_charged` 置 true 时同步更新此列。
