/* 回滚：餐饮固定套餐模板明细图片快照列（20261221090000_add_catering_package_item_image_snapshot）
 *
 * 该列可空，旧代码不感知额外列；如仅回滚应用代码可先不执行本脚本。
 * 若需彻底回退，先确认无新套餐保存写入依赖该列，再执行下方语句删除列（回填的图片数据一并清除）。
 */
ALTER TABLE "marketing_product_package_items"
  DROP COLUMN IF EXISTS "image_url_snapshot";
