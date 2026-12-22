-- 餐饮固定套餐明细模板快照补充菜品图片：C 端套餐内容明细展示缩略图
ALTER TABLE "marketing_product_package_items"
  ADD COLUMN "image_url_snapshot" VARCHAR(500);

-- 历史模板行回填：按当前菜单商品图片补一次，避免老商品需重新保存模板才显示图
UPDATE "marketing_product_package_items" AS p
SET "image_url_snapshot" = m."image_url"
FROM "scan_ordering_menu_products" AS m
WHERE p."menu_product_id" = m."id"
  AND p."image_url_snapshot" IS NULL
  AND m."image_url" IS NOT NULL;
