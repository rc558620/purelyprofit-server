// 团购券订单支付链路辅助：优惠拆解行组装 / 草稿订单落库入参 / 唯一券码生成 / 草稿视图映射
import { BadRequestException } from '@nestjs/common';
import {
  CLUB_VOUCHER_ERROR_CODE,
  clubVoucherError,
} from './club-voucher-orders.errors';
import type { Prisma } from '@prisma/client';
import { Money } from '../../shared/money.utils';
import type { ClubOrderBreakdownItemDto } from '../orders/dto/club-order.dto';
import type { ClubOrderPreviewBreakdownService } from '../orders/club-order-preview-breakdown.service';
import type {
  ClubVoucherOrderContext,
  ClubVoucherPricing,
} from './club-voucher-order-context.service';
import { buildVoucherCode } from './club-voucher-order-code.utils';
import {
  buildVoucherPackageOrderItemCreates,
  type ClubVoucherPackageSnapshot,
} from './club-voucher-order-package.helper';
import {
  buildSpacePackageOrderLineCreates,
  buildSpacePackageOrderTypeCreates,
  resolveSpacePackageCostFen,
  type ClubVoucherSpacePackageSnapshot,
} from './club-voucher-order-space-package.helper';
import {
  CLUB_VOUCHER_GUEST_TYPE,
  CLUB_VOUCHER_PLATFORM,
} from './club-voucher-orders.types';
import {
  VOUCHER_CODE_RETRY_TIMES,
  type ClubVoucherOrderDraftView,
  type VoucherOrderCollectionIdentity,
  type VoucherOrderDraftRow,
} from './club-voucher-order-payment.types';

/** 分 → 元文本（优惠拆解行文案用） */
const toYuanText = (fen: number): string =>
  Money.fromDbCents(fen).toFixedOutputYuan();

/**
 * 优惠拆解快照：与服务商品 preview 同口径（会员售价/等级折扣划线/活动折扣/满减/小计），
 * 订单详情页优惠清单在此基础上补充：原价行（划线）与积分抵扣行（订单使用积分时展示）
 */
export function buildVoucherOrderBreakdownItems(
  breakdownService: ClubOrderPreviewBreakdownService,
  pricing: ClubVoucherPricing,
): ClubOrderBreakdownItemDto[] {
  const baseBreakdownItems = breakdownService.build({
    memberBaselineFen: pricing.memberAmountFen,
    originalPriceFen: pricing.originalAmountFen,
    discountAmountFen: pricing.discountAmountFen,
    promotionDiscountAmountFen: pricing.promotionDiscountFen,
    promotionType: pricing.promotionType,
    promotionTag: pricing.promotionTag,
    discountRate: pricing.discountRate,
    totalReduceFen: pricing.reduceFen,
    reduceRules: pricing.reduceRules,
    finalPriceFen: pricing.paidAmountFen + pricing.pointsDeductFen,
    memberDiscountRate: pricing.memberDiscountRate,
    memberWins: pricing.memberWins,
  });

  return [
    // 原价行：划线表示原价已被会员价/活动覆盖
    {
      id: 'original-price',
      label: '原价',
      value: `¥${toYuanText(pricing.originalAmountFen)}`,
      isDeduction: false,
      isStrikethrough: true,
    },
    ...baseBreakdownItems,
    // 积分抵扣行：仅订单使用积分时展示（预览页积分由开关控制，不写入快照）
    ...(pricing.pointsDeductFen > 0
      ? [
          {
            id: 'points',
            label: '积分抵扣',
            value: `-¥${toYuanText(pricing.pointsDeductFen)}`,
            isDeduction: true,
            isStrikethrough: false,
          },
        ]
      : []),
  ];
}

/** 草稿订单落库入参（商品/顾客/金额均在下单时快照） */
export interface BuildVoucherOrderCreateInputParams {
  orderNo: string;
  storeId: number;
  userId: number;
  customerId: number;
  product: ClubVoucherOrderContext['product'];
  /** 下单用户昵称（空串归一为 null） */
  guestName?: string | null;
  guestPhone?: string | null;
  quantity: number;
  personCount: number;
  /** 下单备注（仅去除首尾空白，空串归一为 null；商家端通知按空值不展示） */
  remark?: string | null;
  pricing: ClubVoucherPricing;
  breakdownItems: ClubOrderBreakdownItemDto[];
  paymentMethod: 'wechat' | 'balance';
  /**
   * 本次预下单实际使用的收款主体；余额支付 / 测试模式没有微信交易，传 null。
   * 建单即落库，支付回调携带权威商户号时会覆盖它。
   */
  collectionIdentity?: VoucherOrderCollectionIdentity | null;
  /** 餐饮固定套餐模板快照：存在时冻结用途/版本/明细/有效期并生成订单明细快照 */
  packageSnapshot?: ClubVoucherPackageSnapshot | null;
  /** 非餐饮空间套餐版本快照（与 packageSnapshot 互斥）：冻结空间规则、明细、适用空间类型与成本 */
  spacePackageSnapshot?: ClubVoucherSpacePackageSnapshot | null;
  /** 套餐定价依据快照 */
  pricingBasisSnapshot?: Prisma.InputJsonValue | null;
}

/** 组装 unpaid 草稿订单的落库入参 */
export function buildVoucherOrderCreateInput(
  params: BuildVoucherOrderCreateInputParams,
): Prisma.ClubVoucherOrderUncheckedCreateInput {
  return {
    platform: CLUB_VOUCHER_PLATFORM,
    storeId: params.storeId,
    userId: params.userId,
    customerId: params.customerId,
    productId: params.product.id,
    productName: params.product.name,
    categoryName: params.product.categoryName,
    productPrice: params.product.price,
    productOriginalPrice: params.product.originalPrice,
    productCostPrice: params.product.costPrice,
    billingModeSnapshot: params.product.billingMode ?? null,
    hourlyRateSnapshot: params.product.hourlyRate ?? null,
    countdownMinutesSnapshot: params.product.countdownMinutes ?? null,
    countdownPriceSnapshot: params.product.countdownPrice ?? null,
    autoCheckoutSnapshot: params.product.autoCheckout ?? null,
    quantity: params.quantity,
    personCount: params.personCount,
    guestName: params.guestName?.trim() || null,
    guestPhone: params.guestPhone ?? null,
    remark: params.remark?.trim() || null,
    guestType: CLUB_VOUCHER_GUEST_TYPE,
    orderNo: params.orderNo,
    originalAmountFen: params.pricing.originalAmountFen,
    // 完整优惠口径 = 原价小计(originalAmountFen) − 实付(paidAmountFen)（含会员价差/活动/满减/积分），与服务详情页“共省”一致
    discountAmountFen: Math.max(
      params.pricing.originalAmountFen - params.pricing.paidAmountFen,
      0,
    ),
    paidAmountFen: params.pricing.paidAmountFen,
    breakdownItems: params.breakdownItems as unknown as Prisma.InputJsonValue,
    pointsDeductFen: params.pricing.pointsDeductFen,
    pointsUsed: params.pricing.pointsUsed,
    paymentChannel: params.paymentMethod,
    // 建单即固化收款主体：回调缺失商户号时，退款与对账仍能定位到这笔钱真正进的账户。
    // 回调携带 sp_mchid / sub_mchid 时以回调为准（见 ClubPaymentOrderRecordService）。
    ...(params.collectionIdentity
      ? {
          spMchId: params.collectionIdentity.spMchId,
          subMchId: params.collectionIdentity.subMchId,
        }
      : {}),
    status: 'unpaid',
    ...(params.packageSnapshot
      ? {
          usage: 'scan_ordering' as const,
          packageVersionId: params.packageSnapshot.versionId,
          packageVersion: params.packageSnapshot.version,
          packageName: params.packageSnapshot.packageName,
          rightsDescription: params.packageSnapshot.rightsDescription,
          validDaysSnapshot: params.packageSnapshot.validDays,
          pricingBasisSnapshot: params.pricingBasisSnapshot ?? {},
          packageItems: {
            create: buildVoucherPackageOrderItemCreates(
              params.packageSnapshot,
              params.quantity,
            ),
          },
        }
      : params.spacePackageSnapshot
        ? {
            usage: 'space' as const,
            packageVersionId: params.spacePackageSnapshot.versionId,
            packageVersion: params.spacePackageSnapshot.version,
            packageName: params.spacePackageSnapshot.packageName,
            rightsDescription: params.spacePackageSnapshot.rightsDescription,
            validDaysSnapshot: params.spacePackageSnapshot.validDays,
            pricingBasisSnapshot: params.pricingBasisSnapshot ?? {},
            // 空间规则冻结列：结账/开台/对账以此为准，不读现售模板
            spacePolicy: params.spacePackageSnapshot.spacePolicy,
            spaceIncludedMinutes: params.spacePackageSnapshot.includedMinutes,
            spaceHourlyRateFen: params.spacePackageSnapshot.hourlyRateFen,
            spaceReferencePriceFen:
              params.spacePackageSnapshot.referenceSpacePriceFen,
            // 整单成本（分）：整份成本优先，否则实物单位成本汇总，按购买份数乘开
            spacePackageCostFen: resolveSpacePackageCostFen({
              snapshot: params.spacePackageSnapshot,
              purchaseQuantity: params.quantity,
              explicitPackCostFen: params.product.costPrice,
            }),
            spaceUsageNotes: params.spacePackageSnapshot.usageNotes,
            spacePackageLines: {
              create: buildSpacePackageOrderLineCreates(
                params.spacePackageSnapshot,
                params.quantity,
              ),
            },
            spacePackageSpaceTypes: {
              create: buildSpacePackageOrderTypeCreates(
                params.spacePackageSnapshot,
              ),
            },
          }
        : {}),
  };
}

/**
 * 生成全局唯一券码候选：**一次批量查重**，调用方应在落账事务之外执行。
 *
 * 改造前每撞一次码就要在事务内多发一条 findUnique，最坏情况给落账事务
 * 增加 3 次往返（持有库存行锁 / 积分行锁的时间同步变长）。
 * 现在一次性生成 N 个候选、一条 `voucherCode IN (...)` 查重再挑第一个空位：
 * 命中率极高（券码空间远大于并发量），事务内只剩一次写入。
 *
 * 唯一索引仍是最终兜底：并发抢占同一枚候选码时，INSERT/UPDATE 会抛 P2002，
 * 由调用方换码重试（见 isVoucherCodeUniqueViolation）。
 */
export async function pickUniqueVoucherCode(
  client: Pick<Prisma.TransactionClient, 'clubVoucherOrder'>,
): Promise<string> {
  const candidates = Array.from({ length: VOUCHER_CODE_RETRY_TIMES }, () =>
    buildVoucherCode(),
  );
  const taken = await client.clubVoucherOrder.findMany({
    where: { voucherCode: { in: candidates } },
    select: { voucherCode: true },
  });
  const takenCodes = new Set(taken.map((row) => row.voucherCode));
  const picked = candidates.find((code) => !takenCodes.has(code));
  if (!picked) {
    throw new BadRequestException(
      clubVoucherError(
        CLUB_VOUCHER_ERROR_CODE.DEPENDENCY_CODE_GENERATION_FAILED,
        '券码生成失败，请重试',
      ),
    );
  }
  return picked;
}

/**
 * 是否为「券码唯一约束冲突」（P2002）。
 *
 * 事务外查重与事务内写入之间存在窗口，并发落账可能抢到同一枚候选码，
 * 必须靠库内唯一索引兜底并换码重试。
 */
export function isVoucherCodeUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === 'P2002'
  );
}

/** 普通空间券计费配置快照字段（未定义字段不参与条件匹配，兼容旧测试/旧数据） */
export interface VoucherProductBillingFields {
  billingMode?: string;
  hourlyRate?: number | null;
  countdownMinutes?: number | null;
  countdownPrice?: number | null;
  autoCheckout?: boolean;
}

/** 建单预占库存时附带的计费配置条件：与报价凭证同源，改配后旧报价不能建单 */
export const buildVoucherProductBillingGuardWhere = (
  product: VoucherProductBillingFields,
): Prisma.MarketingProductWhereInput => ({
  ...(product.billingMode !== undefined
    ? { billingMode: product.billingMode }
    : {}),
  ...(product.hourlyRate !== undefined
    ? { hourlyRate: product.hourlyRate }
    : {}),
  ...(product.countdownMinutes !== undefined
    ? { countdownMinutes: product.countdownMinutes }
    : {}),
  ...(product.countdownPrice !== undefined
    ? { countdownPrice: product.countdownPrice }
    : {}),
  ...(product.autoCheckout !== undefined
    ? { autoCheckout: product.autoCheckout }
    : {}),
});

/** 预占失败后按最新商品行判断是否属于计费配置变化（需作为报价变化拒绝） */
export const hasVoucherProductBillingChanged = (
  current: {
    billingMode: string;
    hourlyRate: number | null;
    countdownMinutes: number | null;
    countdownPrice: number | null;
    autoCheckout: boolean;
  },
  product: VoucherProductBillingFields,
): boolean =>
  (product.billingMode !== undefined &&
    current.billingMode !== product.billingMode) ||
  (product.hourlyRate !== undefined &&
    current.hourlyRate !== product.hourlyRate) ||
  (product.countdownMinutes !== undefined &&
    current.countdownMinutes !== product.countdownMinutes) ||
  (product.countdownPrice !== undefined &&
    current.countdownPrice !== product.countdownPrice) ||
  (product.autoCheckout !== undefined &&
    current.autoCheckout !== product.autoCheckout);

/** 订单实体 → 草稿响应（订单号作为草稿态 id） */
export function toVoucherOrderDraftView(
  order: VoucherOrderDraftRow,
): ClubVoucherOrderDraftView {
  return {
    id: order.orderNo,
    orderNo: order.orderNo,
    status: order.status,
    voucherCode: order.voucherCode,
    amountFen: order.paidAmountFen,
  };
}
