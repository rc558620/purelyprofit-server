-- 餐饮团购券订单套餐明细历史行回填菜品图片：按当前菜单商品图片补一次，避免老订单不显示缩略图
UPDATE "club_voucher_order_package_items" AS o
SET "image_url_snapshot" = m."image_url"
FROM "scan_ordering_menu_products" AS m
WHERE o."menu_product_id" = m."id"
  AND o."image_url_snapshot" IS NULL
  AND m."image_url" IS NOT NULL;
