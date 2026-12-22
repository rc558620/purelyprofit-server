import type { NormalizedSpacePackageSnapshot } from './marketing-space-package.validator';
import type {
  MarketingCustomerStatus,
  MarketingCustomerTierValue,
  MarketingPointsChangeTypeValue,
  MarketingProductSortValue,
  MarketingPromotionStatus,
  VoucherUsageValue,
} from './marketing.utils';

export interface MarketingCustomerRow {
  id: number;
  storeId: number;
  /** 关联的 Member.id（可为 null，兼容历史数据） */
  memberId: number | null;
  /** 关联的 Club 用户 ID（仅扫码点餐等 C 端路径写入，按门店唯一） */
  clubUserId?: number | null;
  name: string;
  phone: string | null;
  avatar: string | null;
  tier: MarketingCustomerTierValue;
  balance: number;
  points: number;
  totalSpent: number;
  visitCount: number;
  lastVisitAt: Date | null;
  remark: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface MarketingRechargeRow {
  id: number;
  storeId: number;
  customerId: number;
  customerName: string;
  amount: number;
  giftAmount: number;
  /** 到账总额（分）= amount + giftAmount */
  totalAmount: number;
  type: string;
  promotionId: number | null;
  promotionName: string | null;
  note: string | null;
  createdAt: Date;
}

export interface MarketingConsumptionRow {
  id: number;
  storeId: number;
  customerId: number;
  customerName: string;
  amount: number;
  balancePaid: number;
  /** 积分抵扣金额（分） */
  pointsDeducted: number;
  /** 实际扣减积分个数（写入时由 ratio 折算固化） */
  actualPointsDeducted: number;
  payType: string;
  itemsSummary: string | null;
  promotionId: number | null;
  promotionName: string | null;
  createdAt: Date;
}

export interface MarketingPointsRecordRow {
  id: number;
  storeId: number;
  customerId: number;
  amount: number;
  type: MarketingPointsChangeTypeValue;
  description: string;
  createdAt: Date;
}

export interface MarketingCountRow {
  count: number;
}

export interface MarketingPromotionRow {
  id: number;
  storeId: number;
  name: string;
  type: string;
  description: string;
  params: unknown;
  startAt: Date;
  endAt: Date;
  usageCount: number;
  totalDiscount: number;
  enabled: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface MarketingProductCategoryRow {
  id: number;
  storeId: number;
  name: string;
  icon: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface MarketingProductPackageItemSpecRow {
  specOptionId: number;
  specGroupName: string | null;
  specOptionName: string;
  extraPriceFen: number;
  sortOrder: number;
}

export interface MarketingProductPackageItemRow {
  menuProductId: number;
  menuProductName: string;
  imageUrl: string | null;
  categoryName: string | null;
  specOptionIds: number[];
  specNames: string[];
  specs: MarketingProductPackageItemSpecRow[];
  quantity: number;
  unitPriceFen: number;
  lineAmountFen: number;
  sortOrder: number;
}

export interface MarketingProductRow {
  id: number;
  storeId: number;
  categoryId: number;
  categoryName: string;
  name: string;
  price: number;
  originalPrice: number | null;
  /** 成本价（分），空则视为无成本 */
  costPrice: number | null;
  image: string | null;
  descriptionTitle: string | null;
  description: string | null;
  stock: number;
  durationMinutes: number | null;
  personCount: number | null;
  unit: string | null;
  /** 商品类型：service=服务商品 voucher=团购券商品 */
  type: 'service' | 'voucher';
  /** 券用途：space=空间/非餐饮团购券，scan_ordering=餐饮固定套餐券 */
  usage: VoucherUsageValue;
  /** 当前套餐模板版本（0=未配置固定套餐） */
  packageVersion: number;
  /** 当前套餐每份菜品原价合计（分） */
  packageOriginalAmountFen: number;
  /** 当前套餐模板明细快照（金额：分） */
  packageItems: MarketingProductPackageItemRow[];
  /** 套餐类型：none=普通券 / space_fixed=空间套餐 / catering_fixed=餐饮套餐 */
  packageKind: 'none' | 'space_fixed' | 'catering_fixed';
  /** 当前空间套餐模板快照（仅 space_fixed 有值） */
  spacePackage: NormalizedSpacePackageSnapshot | null;
  /** 团购券有效天数（type=voucher 时生效） */
  validDays: number | null;
  /** 开台计费方式（type=voucher 时生效）：items=纯消费 timed=纯计时 mixed=混合 countdown=倒计时 */
  billingMode: string;
  /** 计时单价（分，billingMode=timed/mixed 时生效） */
  hourlyRate: number | null;
  /** 预设时长（分钟，billingMode=countdown 时生效） */
  countdownMinutes: number | null;
  /** 台位费（分，billingMode=countdown 时生效） */
  countdownPrice: number | null;
  /** 到时自动结账（billingMode=countdown 时生效） */
  autoCheckout: boolean;
  /** 是否在 C 端商品卡片展示「限时团购」标签（type=voucher 时生效） */
  showGroupBuyTag: boolean;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface MarketingOverviewTrendPoint {
  date: string;
  amount: number;
}

export interface MarketingOverviewMonthlyTrendPoint {
  label: string;
  amount: number | null;
}

export interface MarketingCustomerListQueryInput {
  storeId: number;
  status?: MarketingCustomerStatus;
  tier?: MarketingCustomerTierValue;
  /** 兼容旧版：同时匹配姓名和手机号 */
  keyword?: string;
  /** 独立姓名搜索框关键字 */
  name?: string;
  /** 独立手机号搜索框关键字 */
  phone?: string;
  page?: number;
  pageSize?: number;
}

export interface MarketingRechargeListQueryInput {
  storeId: number;
  customerId?: number;
  startMs?: number;
  endMs?: number;
  page?: number;
  pageSize?: number;
}

export interface MarketingCustomerScopedPageQuery {
  page?: number;
  pageSize?: number;
}

export interface MarketingPointsRecordListQueryInput {
  storeId: number;
  customerId?: number;
  type?: MarketingPointsChangeTypeValue;
  startMs?: number;
  endMs?: number;
  page?: number;
  pageSize?: number;
}

export interface MarketingPromotionListQueryInput {
  storeId: number;
  status?: MarketingPromotionStatus;
  enabled?: boolean;
  page?: number;
  pageSize?: number;
}

export interface MarketingProductListQueryInput {
  storeId: number;
  categoryId?: number;
  sortBy?: MarketingProductSortValue;
  usage?: VoucherUsageValue;
}
