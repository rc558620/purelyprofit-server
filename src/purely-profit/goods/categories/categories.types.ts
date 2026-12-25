export interface CategoryRecord {
  id: number;
  storeId: number;
  name: string;
  icon: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface CategoryIdRecord {
  id: number;
  /** 分类库内标准名称：隐式复用时以该名称回写商品冗余分类字段，避免大小写错位 */
  name: string;
}

export interface CategoryListQueryInput {
  storeId: number;
  keyword?: string;
}

export interface CategoryDuplicateQueryInput {
  storeId: number;
  name: string;
  excludeId?: number;
}

export interface CategoryCreateInput {
  storeId: number;
  name: string;
  icon: string | null;
}

export interface CategoryUpdateInput {
  name?: string;
  icon?: string | null;
}

export interface CategoryRenameProductsInput {
  storeId: number;
  categoryId: number;
  name: string;
}

export interface CategoryClearProductsInput {
  storeId: number;
  categoryId: number;
}
