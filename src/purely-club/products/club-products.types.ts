import type { Prisma } from '@prisma/client';

/** 门店上架商品查询参数（收敛为对象，避免位置参数膨胀） */
export interface ListActiveProductsParams {
  storeId: number;
  categoryId?: number;
  /** 上一页末尾商品 id，与 orderBy id desc 对齐 */
  cursor?: number;
  /** 不传表示不限条数；调用方应尽量下推条数，避免全量读取 */
  take?: number;
  keyword?: string;
  /** 商品用途过滤（餐饮 scan_ordering / 非餐饮 space） */
  usage?: 'space' | 'scan_ordering';
  /** 商品类型过滤（餐饮仅团购券） */
  type?: 'voucher';
}

/** 精选商品展示数量上限 */
export const CLUB_FEATURED_PRODUCT_LIMIT = 6;
/** 列表接口默认返回上限，防止全量加载 */
export const CLUB_PRODUCT_DEFAULT_LIST_LIMIT = 50;
export { CLUB_PRODUCT_NOT_FOUND_MESSAGE } from '../club-errors.constants';

/** 当前套餐模板版本及明细/规格快照读取口径（C 端详情与列表共用） */
export const clubProductPackageVersionSelect = {
  id: true,
  version: true,
  usage: true,
  packageName: true,
  rightsDescription: true,
  personCount: true,
  validDays: true,
  originalAmountFen: true,
  // 非餐饮空间套餐规则与明细快照（C 端不读取成本/提成）
  spacePolicy: true,
  spaceIncludedMinutes: true,
  spaceHourlyRateFen: true,
  spaceReferencePriceFen: true,
  spaceUsageNotes: true,
  spaceLines: {
    orderBy: [{ sortOrder: 'asc' as const }, { id: 'asc' as const }],
    select: {
      kind: true,
      productId: true,
      productNameSnapshot: true,
      unitSnapshot: true,
      categoryNameSnapshot: true,
      imageUrlSnapshot: true,
      specSignature: true,
      quantityPerPack: true,
      basePriceFen: true,
      specExtraAmountFen: true,
      unitPriceFen: true,
      serviceMinutes: true,
      lineAmountFen: true,
      sortOrder: true,
      specs: {
        orderBy: [{ sortOrder: 'asc' as const }, { id: 'asc' as const }],
        select: {
          specOptionId: true,
          specGroupNameSnapshot: true,
          specOptionNameSnapshot: true,
          extraPriceFen: true,
          sortOrder: true,
        },
      },
    },
  },
  spaceTypes: {
    orderBy: [{ sortOrder: 'asc' as const }, { id: 'asc' as const }],
    select: {
      spaceTypeId: true,
      spaceTypeNameSnapshot: true,
      sortOrder: true,
    },
  },
  items: {
    orderBy: [{ sortOrder: 'asc' as const }, { id: 'asc' as const }],
    select: {
      menuProductId: true,
      menuProductNameSnapshot: true,
      imageUrlSnapshot: true,
      categoryNameSnapshot: true,
      quantity: true,
      basePriceFen: true,
      specExtraAmountFen: true,
      unitPriceFen: true,
      lineAmountFen: true,
      sortOrder: true,
      specs: {
        orderBy: [{ sortOrder: 'asc' as const }, { id: 'asc' as const }],
        select: {
          specOptionId: true,
          specGroupNameSnapshot: true,
          specOptionNameSnapshot: true,
          extraPriceFen: true,
          sortOrder: true,
        },
      },
    },
  },
} satisfies Prisma.MarketingProductPackageVersionSelect;

export const clubProductSelect = {
  id: true,
  categoryId: true,
  name: true,
  price: true,
  originalPrice: true,
  image: true,
  descriptionTitle: true,
  description: true,
  stock: true,
  durationMinutes: true,
  personCount: true,
  validDays: true,
  type: true,
  usage: true,
  packageVersion: true,
  showGroupBuyTag: true,
  isActive: true,
  createdAt: true,
  updatedAt: true,
  category: {
    select: {
      name: true,
    },
  },
  packageVersions: {
    orderBy: [{ version: 'desc' as const }],
    take: 1,
    select: clubProductPackageVersionSelect,
  },
} satisfies Prisma.MarketingProductSelect;

export interface ClubProductPackageItemSpecRecord {
  specOptionId: number;
  specGroupNameSnapshot: string | null;
  specOptionNameSnapshot: string;
  extraPriceFen: number;
  sortOrder: number;
}

export interface ClubProductPackageItemRecord {
  menuProductId: number;
  menuProductNameSnapshot: string;
  imageUrlSnapshot: string | null;
  categoryNameSnapshot: string | null;
  quantity: number;
  basePriceFen: number;
  specExtraAmountFen: number;
  unitPriceFen: number;
  lineAmountFen: number;
  sortOrder: number;
  specs: ClubProductPackageItemSpecRecord[];
}

export interface ClubProductSpacePackageLineSpecRecord {
  specOptionId: number;
  specGroupNameSnapshot: string | null;
  specOptionNameSnapshot: string;
  extraPriceFen: number;
  sortOrder: number;
}

export interface ClubProductSpacePackageLineRecord {
  /** 行类型原始值：goods / service（展示前归一化） */
  kind: string;
  productId: number | null;
  productNameSnapshot: string;
  unitSnapshot: string | null;
  categoryNameSnapshot: string | null;
  imageUrlSnapshot: string | null;
  specSignature?: string;
  quantityPerPack: number;
  basePriceFen?: number;
  specExtraAmountFen?: number;
  unitPriceFen: number;
  serviceMinutes: number | null;
  lineAmountFen: number;
  sortOrder: number;
  specs?: ClubProductSpacePackageLineSpecRecord[];
}

export interface ClubProductSpacePackageTypeRecord {
  spaceTypeId: number;
  spaceTypeNameSnapshot: string;
  sortOrder: number;
}

export interface ClubProductPackageVersionRecord {
  id: number;
  version: number;
  usage: string;
  packageName: string;
  rightsDescription: string | null;
  personCount: number | null;
  validDays: number | null;
  originalAmountFen: number;
  items: ClubProductPackageItemRecord[];
  /** 空间套餐规则与明细（餐饮版本为空） */
  spacePolicy?: string | null;
  spaceIncludedMinutes?: number | null;
  spaceHourlyRateFen?: number | null;
  spaceReferencePriceFen?: number | null;
  spaceUsageNotes?: string | null;
  spaceLines?: ClubProductSpacePackageLineRecord[];
  spaceTypes?: ClubProductSpacePackageTypeRecord[];
}

export interface ClubProductRecord {
  id: number;
  categoryId: number;
  name: string;
  price: number;
  originalPrice: number | null;
  image: string | null;
  descriptionTitle: string | null;
  description: string | null;
  stock: number;
  durationMinutes: number | null;
  personCount: number | null;
  /** 团购券有效天数（type=voucher 时生效） */
  validDays: number | null;
  /** 商品类型：service=服务商品 voucher=团购券商品 */
  type: 'service' | 'voucher';
  /** 券用途（历史测试构造可能缺省，读取侧按 space 兜底） */
  usage?: 'space' | 'scan_ordering';
  /** 当前套餐模板版本号 */
  packageVersion?: number;
  /** 当前套餐模板版本快照（餐饮固定套餐/空间套餐） */
  packageVersions?: ClubProductPackageVersionRecord[];
  /** 是否展示「限时团购」标签（商家开关，默认展示） */
  showGroupBuyTag: boolean;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
  category?: {
    name: string;
  } | null;
}

export interface ClubProductDiscountPromotion {
  id: number;
  discountRate: number;
  tag: string;
}

export interface ClubProductReducePromotion {
  id: number;
  thresholdFen: number;
  reduceAmountFen: number;
  tag: string;
}

export interface ClubProductPricingContext {
  memberDiscountRate: number | null;
  /** 当前用户是否为首单买家（consumptionCount === 0）；用于在视图层显式拦截首单折扣 */
  isFirstOrderBuyer: boolean;
  firstOrderPromotions: ClubProductDiscountPromotion[];
  discountPromotions: ClubProductDiscountPromotion[];
  reducePromotions: ClubProductReducePromotion[];
}

/** 已应用的优惠活动摘要（返回给前端展示） */
export interface ClubAppliedPromotion {
  /** 活动 ID */
  id: string;
  /** 活动类型 */
  type: 'discount' | 'first_order_discount' | 'reduce' | 'member_level';
  /** 展示标签（如 "7折 优惠"、"首单 8折"、"满500减50"、"9折会员价"） */
  tag: string;
  /** 折扣率（0-100 整数），仅 discount / first_order_discount / member_level 有值 */
  discountRate?: number;
  /** 该活动节省金额（元） */
  savingAmount: number;
  /** 是否被更优折扣覆盖（前端划线展示） */
  overridden?: boolean;
}
