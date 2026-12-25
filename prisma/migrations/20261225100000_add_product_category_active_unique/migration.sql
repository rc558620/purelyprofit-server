-- 同一门店未软删除分类名称唯一：为 ensureProductCategory / CategoriesWriteService 的 P2002 兜底提供真实约束
DROP INDEX IF EXISTS "product_categories_store_id_name_idx";

CREATE UNIQUE INDEX "uq_product_categories_store_name_active"
  ON "product_categories" ("store_id", "name")
  WHERE "deleted_at" IS NULL;
