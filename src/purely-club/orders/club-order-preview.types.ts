/**
 * Club 服务订单预览公共类型
 *
 * 从 club-order-preview.service.ts 提取（refactor 模式），供单商品预览服务、
 * 多行营销预览服务与扫码点餐适配器复用，避免类型定义与主 service 文件耦合。
 */
import type { ClubOrderBreakdownItemDto } from './dto/club-order.dto';
import type { ClubServicePricingResolution } from './club-order-promotions.service';
import type { ClubActivePromotionRecord } from '../shared/club-promotion.repository';

/** 营销预览行（扫码点餐菜单行：单价分 + 数量） */
export interface ClubMarketingPreviewLine {
  unitAmountFen: number;
  quantity: number;
}

/** 营销预览结果（扫码点餐适配器消费） */
export interface ClubMarketingPreviewResult {
  /** 活动折扣实际胜出行产生的优惠合计（分，不含会员等级折扣与满减） */
  productDiscountAmountFen: number;
  /** 订单满减减免金额（分，满减活动同店启用唯一至多一个，满足门槛减一次，否则为 0） */
  orderDiscountAmountFen: number;
  /** 会员等级折扣实际胜出行产生的优惠合计（分）。菜单行 unitAmountFen 为 basePrice+规格加价（不含等级折扣），
   *  等级折后价与活动折后价按行取低，仅会员胜出行计入本值；调用方需将其并入商品级优惠分摊到行。 */
  memberDiscountFen: number;
  /** 满减后、积分抵扣前的应付金额（分）；积分抵扣后实付见 afterPointsPriceFen。 */
  payableAmountFen: number;
  pointsDeductFen: number;
  pointsUsed: number;
  afterPointsPriceFen: number;
  redeemRatioPoints: number;
  availablePoints: number;
  breakdownItems: ClubOrderBreakdownItemDto[];
}

/** 行级竞争结果：会员折后价 vs 活动折后价，取更低者生效（不叠加） */
export interface ClubLineCompetitionResult {
  beforeReduceAmountFen: number;
  productDiscountAmountFen: number;
  memberDiscountFen: number;
}

/** 满减生效规则（门槛分 / 减免分） */
export interface ClubReduceRule {
  thresholdFen: number;
  reduceAmountFen: number;
}

/** 单商品服务订单预览的订单级金额结果（全部为分） */
export interface ClubServiceOrderAmounts {
  memberBaselineTotalFen: number;
  originalPriceFen: number;
  beforeReduceTotalFen: number;
  orderReduceFen: number;
  finalPriceFen: number;
  discountTotalFen: number;
  promotionDiscountTotalFen: number;
  memberWins: boolean;
  reduceRules: ClubReduceRule[];
}

/** 余额充足性检查结果（由后端计算，前端仅展示） */
export interface ClubBalanceCheckResult {
  balanceEnough: boolean;
  insufficientBalanceMessage: string | null;
  /** 积分抵扣后实付（分），供响应组装复用 */
  afterPointsPriceFen: number;
}

/** 积分抵扣预览结果 */
export interface ClubPointsPreviewResult {
  pointsDeductFen: number;
  pointsUsed: number;
  afterPointsPriceFen: number;
  redeemRatioPoints: number;
  availablePoints: number;
}

/** resolveServiceOrderAmounts 参数（订单级金额计算） */
export interface ClubResolveServiceOrderAmountsParams {
  storeId: number;
  productPriceFen: number;
  originalPriceFen: number;
  quantity: number;
  pricing: ClubServicePricingResolution;
  memberDiscountRate: number | null;
  /** 与行级定价共用的活动快照，避免订单级满减重复加载 */
  promotions: ClubActivePromotionRecord[];
}

/** buildPreviewResponse 参数（预览响应组装） */
export interface ClubBuildPreviewResponseParams {
  amounts: ClubServiceOrderAmounts;
  pricing: ClubServicePricingResolution;
  quantity: number;
  memberDiscountRate: number | null;
  pointsDeductFen: number;
  pointsUsed: number;
  balanceCheck: ClubBalanceCheckResult;
}

/** buildMarketingBreakdown 参数（营销预览拆解行构建） */
export interface ClubBuildMarketingBreakdownParams {
  lines: ClubMarketingPreviewLine[];
  resolutions: ClubServicePricingResolution[];
  competition: ClubLineCompetitionResult;
  reduceDetail: { totalReduceFen: number; reduceRules: ClubReduceRule[] };
  orderDiscountAmountFen: number;
  payableAmountFen: number;
  memberDiscountRate: number | null;
  representativeResolution: ClubServicePricingResolution;
}

/** 营销行级定价结果（每行定价 + 竞争 + 订单级满减） */
export interface ClubLinesPricingResult {
  resolutions: ClubServicePricingResolution[];
  competition: ClubLineCompetitionResult;
  reduceDetail: { totalReduceFen: number; reduceRules: ClubReduceRule[] };
  orderDiscountAmountFen: number;
  payableAmountFen: number;
}
