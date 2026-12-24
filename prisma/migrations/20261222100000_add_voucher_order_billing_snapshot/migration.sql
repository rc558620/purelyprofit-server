-- 普通空间团购券购券时冻结开台计费配置快照，避免商品转为空间套餐或改配后旧券按新配置计费
ALTER TABLE "club_voucher_orders"
  ADD COLUMN "billing_mode_snapshot" VARCHAR(20),
  ADD COLUMN "hourly_rate_snapshot" INTEGER,
  ADD COLUMN "countdown_minutes_snapshot" INTEGER,
  ADD COLUMN "countdown_price_snapshot" INTEGER,
  ADD COLUMN "auto_checkout_snapshot" BOOLEAN;

-- 历史普通券回填：仅对尚未转为套餐的普通空间券商品，当前商品计费配置仍可核实，直接回填快照；
-- 已转套餐商品的历史券无可靠依据，保持 NULL，由读券/开台链路要求人工确认计费方式。
UPDATE "club_voucher_orders" AS o
SET "billing_mode_snapshot" = p."billing_mode",
    "hourly_rate_snapshot" = p."hourly_rate",
    "countdown_minutes_snapshot" = p."countdown_minutes",
    "countdown_price_snapshot" = p."countdown_price",
    "auto_checkout_snapshot" = p."auto_checkout"
FROM "marketing_products" AS p
WHERE o."product_id" = p."id"
  AND o."usage" = 'space'
  AND o."package_version_id" IS NULL
  AND (o."package_version" IS NULL OR o."package_version" = 0)
  AND o."billing_mode_snapshot" IS NULL
  AND p."usage" = 'space'
  AND p."package_version" = 0;
