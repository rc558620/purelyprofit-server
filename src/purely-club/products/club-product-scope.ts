// C 端商品目录作用域：按门店业态收敛可售商品用途与类型，首页/列表/详情/预览/下单共用。
/** 券用途（与 Prisma VoucherUsage 对齐） */
export type ClubVoucherUsage = 'space' | 'scan_ordering';

/** 商品目录作用域 */
export interface ClubProductCatalogScope {
  /** 当前门店可售商品用途：餐饮固定套餐 scan_ordering / 其余 space */
  usage: ClubVoucherUsage;
  /** 餐饮只允许团购券；非餐饮不限类型（含服务商品与空间团购券） */
  type?: 'voucher';
  /** 是否餐饮固定套餐目录 */
  isCatering: boolean;
}

/** 根据门店业态推导商品目录作用域（未知业态按非餐饮安全默认） */
export const resolveClubProductCatalogScope = (store: {
  businessMode?: string | null;
}): ClubProductCatalogScope =>
  store.businessMode === 'catering'
    ? { usage: 'scan_ordering', type: 'voucher', isCatering: true }
    : { usage: 'space', isCatering: false };
