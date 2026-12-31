import { BadRequestException, Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';
import { Money } from '../../shared/money.utils';
import {
  CLUB_PRODUCT_ERROR_CODE,
  clubProductError,
} from './club-products.errors';
import {
  mapClubProductSpacePackage,
  resolveClubProductPackageKind,
  resolveClubProductPackageVersion,
} from './club-product-space-package.mapper';
import type {
  ClubProductDto,
  ClubServiceProductTypeValue,
} from './dto/club-product.dto';
import type {
  ClubAppliedPromotion,
  ClubProductDiscountPromotion,
  ClubProductPricingContext,
  ClubProductRecord,
  ClubProductReducePromotion,
} from './club-products.types';

interface ClubProductBestDiscount {
  promotionId: string;
  promotionType: 'first_order_discount' | 'discount';
  discountRate: number;
  promotionTag: string;
  /** 活动折扣后的价格（分） */
  amountFen: number;
}

interface ClubProductPricingResult {
  /** 会员售价 = product.price（已是会员价） */
  memberPriceFen: number;
  /** 最终价格（竞争胜出价 - 满减） */
  finalPriceFen: number;
  /** 命中的活动折扣（竞争模型中的胜出活动） */
  bestDiscount: ClubProductBestDiscount | null;
  /** 活动折扣是否优于会员价 */
  levelOverridden: boolean;
  /** 总满减减免金额（分） */
  totalReduceFen: number;
  /** 已应用的优惠活动列表 */
  appliedPromotions: ClubAppliedPromotion[];
}

@Injectable()
export class ClubProductViewService {
  toClubProduct(
    product: ClubProductRecord,
    hotProductIds: Set<number>,
    pricingContext: ClubProductPricingContext,
  ): ClubProductDto {
    const isHot = hotProductIds.has(product.id);
    const packageKind = resolveClubProductPackageKind(product);
    const packageVersion = resolveClubProductPackageVersion(product);
    if (
      (packageKind === 'space_fixed' ||
        (packageKind === 'catering_fixed' &&
          (product.packageVersion ?? 0) > 0)) &&
      !packageVersion
    ) {
      throw new BadRequestException(
        clubProductError(
          CLUB_PRODUCT_ERROR_CODE.RULE_PACKAGE_NOT_AVAILABLE,
          '团购套餐内容暂不可售，请稍后重试',
        ),
      );
    }
    const spacePackage =
      packageKind === 'space_fixed'
        ? mapClubProductSpacePackage(packageVersion)
        : undefined;
    const validDays = packageVersion?.validDays ?? product.validDays;
    const categoryTag = this.getCategoryName(product);
    const stock = this.getProductStock(product);
    const validityDesc = this.buildValidityDesc(product);
    const pricing = this.resolvePricing(product.price, pricingContext);
    const tags = Array.from(
      new Set([
        ...(isHot ? ['热销'] : []),
        ...(categoryTag ? [categoryTag] : []),
        ...(product.personCount && product.personCount > 1 ? ['多人适用'] : []),
      ]),
    );

    return {
      id: String(product.id),
      name: product.name,
      categoryId: String(product.categoryId),
      categoryName: this.getCategoryName(product) || undefined,
      ...(product.descriptionTitle?.trim()
        ? { descriptionTitle: product.descriptionTitle.trim() }
        : {}),
      description: product.description?.trim() || '暂无服务说明',
      coverImage: product.image?.trim() || '',
      originalPrice: Money.fromDbCents(
        product.originalPrice ?? product.price,
      ).toOutputYuan(),
      // ── 价格展示基准规则（设计决策，勿修改）──
      // "会员价"使用 product.price 展示，product.price 本身就是会员价。
      memberPrice: Money.fromDbCents(product.price).toOutputYuan(),
      // ── finalPrice（设计决策，勿修改）──
      // 首页/列表页展示价 = 竞争胜出价 + 满减 后的最终价，
      // 来自 pricing.finalPriceFen（计算链完整，无需覆盖）。
      finalPrice: Money.fromDbCents(pricing.finalPriceFen).toOutputYuan(),
      ...(pricingContext.memberDiscountRate !== null
        ? { memberDiscountRate: pricingContext.memberDiscountRate }
        : {}),
      levelOverridden: pricing.levelOverridden,
      ...(pricing.bestDiscount
        ? {
            promotionId: pricing.bestDiscount.promotionId,
            promotionType: pricing.bestDiscount.promotionType,
            discountRate: pricing.bestDiscount.discountRate,
            promotionTag: pricing.bestDiscount.promotionTag,
          }
        : {}),
      ...(pricing.totalReduceFen > 0
        ? {
            reduceAmount: Money.fromDbCents(
              pricing.totalReduceFen,
            ).toOutputYuan(),
          }
        : {}),
      ...(pricing.appliedPromotions.length > 0
        ? { appliedPromotions: pricing.appliedPromotions }
        : {}),
      // 总节省金额：原价 - 最终价（不含积分抵扣），有节省时才返回
      ...(pricing.finalPriceFen < (product.originalPrice ?? product.price)
        ? {
            totalSavingAmount: Money.fromDbCents(
              (product.originalPrice ?? product.price) - pricing.finalPriceFen,
            ).toOutputYuan(),
          }
        : {}),
      type: this.resolveProductType(product),
      tags,
      isHot,
      // 限时团购标签：直接透传商家开关，不做「缺字段=展示」兜底，
      // 避免字段链路漏字段时静默把商家已关闭的标签重新放出来
      showGroupBuyTag: product.showGroupBuyTag === true,
      isActive: product.isActive,
      stock,
      ...(product.durationMinutes
        ? { durationMinutes: product.durationMinutes }
        : {}),
      ...(product.personCount ? { personCount: product.personCount } : {}),
      ...(validityDesc ? { validityDesc } : {}),
      ...(product.usage ? { usage: product.usage } : {}),
      ...(validDays ? { validDays } : {}),
      packageKind,
      ...(packageKind === 'space_fixed' && packageVersion
        ? { packageVersion: packageVersion.version }
        : {}),
      ...(packageKind === 'catering_fixed' && packageVersion
        ? this.buildPackageFields(packageVersion)
        : {}),
      ...(spacePackage ? { spacePackage } : {}),
      createdAt: product.createdAt.getTime(),
      updatedAt: product.updatedAt.getTime(),
    };
  }

  /** 组装餐饮固定套餐模板快照字段（金额元展示，与商品 DTO 口径一致） */
  private buildPackageFields(
    version: NonNullable<ClubProductRecord['packageVersions']>[number],
  ): Pick<
    ClubProductDto,
    | 'packageVersion'
    | 'packageName'
    | 'rightsDescription'
    | 'packageOriginalAmount'
    | 'packageItems'
  > {
    return {
      packageVersion: version.version,
      packageName: version.packageName,
      ...(version.rightsDescription?.trim()
        ? { rightsDescription: version.rightsDescription.trim() }
        : {}),
      packageOriginalAmount: Money.fromDbCents(
        version.originalAmountFen,
      ).toOutputYuan(),
      packageItems: version.items.map((item) => ({
        menuProductId: String(item.menuProductId),
        menuProductName: item.menuProductNameSnapshot,
        ...(item.imageUrlSnapshot ? { imageUrl: item.imageUrlSnapshot } : {}),
        ...(item.categoryNameSnapshot
          ? { categoryName: item.categoryNameSnapshot }
          : {}),
        specOptionIds: item.specs.map((spec) => String(spec.specOptionId)),
        specNames: item.specs.map((spec) => spec.specOptionNameSnapshot),
        specs: item.specs.map((spec) => ({
          specOptionId: String(spec.specOptionId),
          name: spec.specOptionNameSnapshot,
          ...(spec.specGroupNameSnapshot
            ? { groupName: spec.specGroupNameSnapshot }
            : {}),
          extraPrice: Money.fromDbCents(spec.extraPriceFen).toOutputYuan(),
          sortOrder: spec.sortOrder,
        })),
        quantity: item.quantity,
        unitPrice: Money.fromDbCents(item.unitPriceFen).toOutputYuan(),
        lineAmount: Money.fromDbCents(item.lineAmountFen).toOutputYuan(),
        sortOrder: item.sortOrder,
      })),
    };
  }

  /**
   * 解析商品单件展示定价（列表/首页/详情卡片展示价，非整单下单口径）
   *
   * 计算流水线（单件）：
   *   product.price（会员售价） → [等级折后价 vs 活动折后价取低] → [单件满减] → 单件展示 finalPrice
   *
   * 规则说明：
   *   - 基准价为 product.price（admin 设定的会员售价，不乘等级折扣率直接作展示基准）；
   *     活动折扣（discount / discount_day / first_order_discount）基于它计算并竞争取一个最低价。
   *   - 会员等级折后价 = applyPercentDiscount(product.price, round(memberDiscountRate × 100))
   *     （折扣率先取整为百分比再算），与活动折后价取低；这与订单预览用 Math.round(price × rate) 略有精度差异。
   *   - 满减按「单件竞争胜出价 afterDiscountFen」判门槛（满减活动同店启用唯一至多一个，满足门槛减一次固定金额）；
   *     整单下单预览/建单则按订单总额判满减门槛，多件购买时满减结果可能与单件展示价不同。
   *   - 本处包含等级折扣竞争；整单购买时订单预览与建单同样包含等级折扣竞争（满减按整单总额判门槛）。
   */
  private resolvePricing(
    amountFen: number,
    pricingContext: ClubProductPricingContext,
  ): ClubProductPricingResult {
    // 1. 活动折扣的基准价 = amountFen（product.price 会员售价）。
    //    这里只在计算「活动折扣候选价」时不乘 memberDiscountRate（避免等级折扣与活动折扣连乘成折上折）；
    //    等级折扣会在下方单独算出等级折后价，与活动折后价取低竞争。
    const baselineAmountFen = amountFen;
    const hasLevelDiscount =
      pricingContext.memberDiscountRate !== null &&
      pricingContext.memberDiscountRate < 1;

    // 2. 活动折扣竞争：discount / discount_day（装入 discountPromotions）与首单折扣分别算折后价，
    //    彼此互斥只取折后单价最低的一个，不做折上折
    let bestDiscount: ClubProductBestDiscount | null = null;

    // 2a. 普通折扣与折扣日（discountPromotions 中已包含 discount 与 discount_day，基于 product.price 计算）
    pricingContext.discountPromotions.forEach((promotion) => {
      const candidate = this.buildDiscountCandidate(
        baselineAmountFen,
        promotion,
      );
      if (
        candidate &&
        (!bestDiscount || candidate.amountFen < bestDiscount.amountFen)
      ) {
        bestDiscount = candidate;
      }
    });

    // 2b. 首单优惠（first_order_discount 类型，基于 product.price 竞争）
    //     仅当 isFirstOrderBuyer 为 true（本店无消费流水）时参与
    if (pricingContext.isFirstOrderBuyer) {
      pricingContext.firstOrderPromotions.forEach((promotion) => {
        const candidate = this.buildFirstOrderCandidate(
          baselineAmountFen,
          promotion,
        );
        if (
          candidate &&
          (!bestDiscount || candidate.amountFen < bestDiscount.amountFen)
        ) {
          bestDiscount = candidate;
        }
      });
    }

    // 重新绑定类型，修复 TypeScript forEach 闭包突变窄化问题
    const chosenDiscount = bestDiscount as ClubProductBestDiscount | null;

    // 等级折扣与活动折扣竞争取低（与服务预览、团购券、扫码点餐取低逻辑同类，但满减按单件口径）：
    // 注意等级折后价先将 memberDiscountRate 乘 100 取整成百分比再算；与订单预览/建单用 Math.round(price*rate) 略有精度差异。
    // 会员折后价更低或相等时等级胜出；活动折后价更低时活动胜出（levelOverridden=true）。
    const memberPriceFen = hasLevelDiscount
      ? this.applyPercentDiscount(
          baselineAmountFen,
          this.toRate100(pricingContext.memberDiscountRate),
        )
      : baselineAmountFen;
    const activityPriceFen = chosenDiscount?.amountFen ?? baselineAmountFen;
    const memberWins = memberPriceFen <= activityPriceFen;
    const afterDiscountFen = Math.min(memberPriceFen, activityPriceFen);
    // 活动胜出（且存在活动）时会员等级折扣被覆盖
    const levelOverridden =
      hasLevelDiscount && chosenDiscount !== null && !memberWins;

    // 3. 单件满减：按单件竞争胜出价 afterDiscountFen 判门槛；
    //    满减活动同店启用唯一（至多一个），满足门槛减一次固定金额，不随数量翻倍。
    let totalReduceFen = 0;
    const reduceApplied: Array<{
      promotion: ClubProductReducePromotion;
      savingFen: number;
    }> = [];

    pricingContext.reducePromotions.forEach((promotion) => {
      if (afterDiscountFen >= promotion.thresholdFen) {
        totalReduceFen += promotion.reduceAmountFen;
        reduceApplied.push({
          promotion,
          savingFen: promotion.reduceAmountFen,
        });
      }
    });

    // 4. 单件展示最终价 = 竞争胜出单价 − 单件满减合计（不为负）
    const finalPriceFen = Math.max(afterDiscountFen - totalReduceFen, 0);

    // 5. 构建优惠活动展示列表（含展示项与划线/覆盖标记，不代表每一项都同时实际扣减）
    const appliedPromotions: ClubAppliedPromotion[] = [];

    // 5a. 会员等级折扣项（有有效等级折扣率即展示，savingAmount 固定为 0；被活动覆盖时 overridden=true）
    if (hasLevelDiscount) {
      appliedPromotions.push({
        id: 'member_level',
        type: 'member_level',
        tag: this.buildLevelDiscountTag(pricingContext.memberDiscountRate),
        discountRate: this.toRate100(pricingContext.memberDiscountRate),
        savingAmount: 0,
        overridden: levelOverridden,
      });
    }

    // 5b. 活动折扣竞争胜者（即使被等级折扣覆盖也照常 push，且本对象无 overridden 字段——
    //     活动是否被覆盖须结合 levelOverridden 判断；savingAmount 为活动理论节省）
    if (chosenDiscount) {
      appliedPromotions.push({
        id: chosenDiscount.promotionId,
        type: chosenDiscount.promotionType,
        tag: chosenDiscount.promotionTag,
        discountRate: chosenDiscount.discountRate,
        savingAmount: Money.fromDbCents(
          Math.max(baselineAmountFen - chosenDiscount.amountFen, 0),
        ).toOutputYuan(),
      });
    }

    // 5c. 满减活动
    reduceApplied.forEach(({ promotion, savingFen }) => {
      appliedPromotions.push({
        id: String(promotion.id),
        type: 'reduce',
        tag: promotion.tag,
        savingAmount: Money.fromDbCents(savingFen).toOutputYuan(),
      });
    });

    return {
      memberPriceFen: baselineAmountFen,
      finalPriceFen,
      bestDiscount: chosenDiscount,
      levelOverridden,
      totalReduceFen,
      appliedPromotions,
    };
  }

  private buildDiscountCandidate(
    baseAmountFen: number,
    promotion: ClubProductDiscountPromotion,
  ): ClubProductBestDiscount | null {
    const amountFen = this.applyPercentDiscount(
      baseAmountFen,
      promotion.discountRate,
    );
    // 必须比基准价便宜才有效
    if (amountFen >= baseAmountFen) {
      return null;
    }

    return {
      amountFen,
      promotionId: String(promotion.id),
      promotionType: 'discount',
      discountRate: promotion.discountRate,
      promotionTag: promotion.tag,
    };
  }

  private buildFirstOrderCandidate(
    baseAmountFen: number,
    promotion: ClubProductDiscountPromotion,
  ): ClubProductBestDiscount | null {
    const amountFen = this.applyPercentDiscount(
      baseAmountFen,
      promotion.discountRate,
    );
    if (amountFen >= baseAmountFen) {
      return null;
    }

    return {
      amountFen,
      promotionId: String(promotion.id),
      promotionType: 'first_order_discount',
      discountRate: promotion.discountRate,
      promotionTag: promotion.tag,
    };
  }

  private resolveProductType(
    product: ClubProductRecord,
  ): ClubServiceProductTypeValue {
    // 团购券商品：后端显式标记 type=voucher，优先透出，前端走团购券下单链路
    if (product.type === 'voucher') {
      return 'voucher';
    }

    if (product.personCount && product.personCount > 1) {
      return 'package';
    }

    if (product.durationMinutes && product.durationMinutes >= 90) {
      return 'experience';
    }

    return 'product';
  }

  private buildValidityDesc(product: ClubProductRecord): string | undefined {
    const parts: string[] = [];
    if (product.durationMinutes) {
      parts.push(`单次服务约 ${product.durationMinutes} 分钟`);
    }
    if (product.personCount) {
      parts.push(`适用 ${product.personCount} 人`);
    }
    return parts.length > 0 ? parts.join(' · ') : undefined;
  }

  private getCategoryName(product: ClubProductRecord): string {
    return product.category?.name?.trim() ?? '';
  }

  private getProductStock(product: ClubProductRecord): number {
    return product.stock;
  }

  private applyPercentDiscount(
    amountFen: number,
    discountRate: number,
  ): number {
    return new Decimal(amountFen)
      .mul(discountRate)
      .div(100)
      .toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
      .toNumber();
  }

  /** 等级折扣率 → 0-100 整数或一位小数（如 0.81 → 81，0.8 → 80） */
  private toRate100(memberDiscountRate: number | null): number {
    return new Decimal(memberDiscountRate ?? 1)
      .mul(100)
      .toDecimalPlaces(0)
      .toNumber();
  }

  /** 等级折扣率 → "X折会员价" 标签（如 0.81 → "8.1折会员价"，0.8 → "8折会员价"） */
  private buildLevelDiscountTag(memberDiscountRate: number | null): string {
    const fold = new Decimal(memberDiscountRate ?? 1)
      .mul(10)
      .toDecimalPlaces(1);
    const foldText = fold.isInteger() ? fold.toFixed(0) : fold.toFixed(1);
    return `${foldText}折会员价`;
  }
}
