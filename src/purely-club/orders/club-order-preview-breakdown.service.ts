import { Injectable } from '@nestjs/common';
import { Money } from '../../shared/money.utils';
import { buildReduceTag } from './club-order-promotions.utils';
import type { ClubOrderBreakdownItemDto } from './dto/club-order.dto';

@Injectable()
export class ClubOrderPreviewBreakdownService {
  /**
   * 构建展示用拆解行（展示模型，非严格的加减勾稽表）：
   * - level-discount 行金额按传入 memberBaselineFen × (1 − rate) 四舍五入计算，为理论展示值；
   *   若调用方按单价先 round 再乘数量，两者可能存在几分舍入差。
   * - memberWins=true 时活动行 isStrikethrough=true（仅对比展示、未实际扣减），但其 isDeduction 仍为 true；
   *   isDeduction 仅供前端着色使用，调用方不得据 isDeduction 对各行金额求和。
   * - 在扫码点餐多行场景下，调用方传入的 memberWins 为整单标志（memberDiscountFen > 0）。
   *   因活动全店通用且折后单价舍入单调，常规参数下各行胜负方向一致；仅在等级折扣率与活动
   *   折后比例极接近、部分行舍入打平（<= 归会员）而部分行活动严格更低时，汇总划线归属才为近似展示。
   */
  build(params: {
    memberBaselineFen: number;
    originalPriceFen: number;
    discountAmountFen: number;
    promotionDiscountAmountFen: number;
    promotionType: string | null;
    promotionTag: string | null;
    discountRate: number | null;
    totalReduceFen: number;
    finalPriceFen: number;
    memberDiscountRate: number | null;
    /** 会员等级折扣是否胜出：单商品预览传真实胜负，多行营销预览传「是否存在会员胜出行」；true 时活动行划线展示 */
    memberWins?: boolean;
    /** 全部生效的满减规则（门槛分/减免分），拼接为“满xxx减xxx、满yyy减yyy”标签；空数组回退“满减优惠” */
    reduceRules?: Array<{ thresholdFen: number; reduceAmountFen: number }>;
  }): ClubOrderBreakdownItemDto[] {
    const items: ClubOrderBreakdownItemDto[] = [
      {
        id: 'member-price',
        label: '会员售价',
        value: `¥${this.formatFenToYuanText(params.memberBaselineFen)}`,
        isDeduction: false,
        isStrikethrough: false,
      },
    ];
    const memberRate = params.memberDiscountRate;
    const hasMemberRate = memberRate != null && memberRate < 1;
    const levelDiscountFen = hasMemberRate
      ? Math.round(params.memberBaselineFen * (1 - memberRate))
      : 0;
    const hasActivity = params.promotionType !== null;
    // 会员等级折扣胜出（活动被覆盖）时，会员行正常展示、活动行划线；
    // 活动胜出时维持原语义：会员行划线、活动行正常。
    const memberWins = params.memberWins === true;
    if (levelDiscountFen > 0 && hasMemberRate) {
      items.push({
        id: 'level-discount',
        label: `会员等级折扣 ${this.formatDiscountRateLabel(memberRate)}`,
        value: `-¥${this.formatFenToYuanText(levelDiscountFen)}`,
        isDeduction: !hasActivity || memberWins,
        isStrikethrough: hasActivity && !memberWins,
      });
    }
    if (
      params.promotionType !== null &&
      params.promotionDiscountAmountFen > 0
    ) {
      items.push({
        id: `promotion-${params.promotionType}`,
        // 首单优惠单独成标签（“首单 X折”），其余活动统一“活动折扣 X折”
        label:
          params.promotionType === 'first_order_discount'
            ? params.discountRate != null
              ? `首单 ${this.formatDiscountRateLabel(params.discountRate / 100)}`
              : (params.promotionTag ?? '首单优惠')
            : params.discountRate != null
              ? `活动折扣 ${this.formatDiscountRateLabel(params.discountRate / 100)}`
              : (params.promotionTag ?? '活动折扣'),
        value: `-¥${this.formatFenToYuanText(params.promotionDiscountAmountFen)}`,
        isDeduction: true,
        isStrikethrough: memberWins,
      });
    }
    if (params.totalReduceFen > 0) {
      items.push({
        id: 'reduce',
        label: this.buildReduceLabel(params.reduceRules),
        value: `-¥${this.formatFenToYuanText(params.totalReduceFen)}`,
        isDeduction: true,
        isStrikethrough: false,
      });
    }
    items.push({
      id: 'price-before-points',
      label: '优惠后小计',
      value: `¥${this.formatFenToYuanText(params.finalPriceFen)}`,
      isDeduction: false,
      isStrikethrough: false,
    });
    return items;
  }

  private formatFenToYuanText(cents: number): string {
    return Money.fromDbCents(cents)
      .toFixedOutputYuan()
      .replace(/\.00$/, '')
      .replace(/(\.\d)0$/, '$1');
  }

  private formatDiscountRateLabel(rate: number): string {
    const zhe = +(rate * 10).toFixed(1);
    return `${zhe}折`;
  }

  /** 满减标签：多个生效规则用顿号连接；无规则时回退“满减优惠” */
  private buildReduceLabel(
    reduceRules:
      | Array<{
          thresholdFen: number;
          reduceAmountFen: number;
        }>
      | undefined,
  ): string {
    if (!reduceRules || reduceRules.length === 0) {
      return '满减优惠';
    }
    return reduceRules
      .map((rule) =>
        buildReduceTag(rule.thresholdFen, rule.reduceAmountFen, ''),
      )
      .join('、');
  }
}
