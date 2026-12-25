/* 回滚：同一门店未软删除分类名称唯一约束（20261225100000_add_product_category_active_unique） */
DROP INDEX IF EXISTS "uq_product_categories_store_name_active";

CREATE INDEX "product_categories_store_id_name_idx"
  ON "product_categories" ("store_id", "name")
  WHERE "deleted_at" IS NULL;
