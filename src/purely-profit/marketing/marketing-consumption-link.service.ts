import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { Money } from '../../shared/money.utils';
import { PrismaService } from '../../prisma/prisma.service';
import { CacheInvalidatorService } from '../../redis/cache-invalidator.service';
import { queryCustomerSpendSumAndTierThresholds } from './marketing-tier.query';
import {
  calcCustomerTier,
  normalizePhone,
  type MarketingPayTypeValue,
} from './marketing.utils';

/**
 * 空间结算联动营销中心的入参。
 */
export interface LinkSpaceSettlementConsumptionParams {
  storeId: number;
  /** 开台已识别的营销顾客档案 ID：提供时优先于手机号定位，避免扣款与记账主体错配 */
  customerId?: number | null;
  /** 客人姓名（可为空，用于创建会员时的默认昵称） */
  guestName?: string | null;
  /** 客人手机号（未提供 customerId 时用于匹配/创建会员） */
  guestPhone?: string | null;
  /** 本次结账储值余额抵扣金额（元）：写入 balancePaid，供 C 端储值流水与累计消费统计 */
  balancePaidYuan?: number;
  /** 结算实收金额（元，含商品与时长费用，退款/纯抵扣时可能为 0 或负数） */
  totalRevenueYuan: number;
  /** 结算支付方式（SalesPaymentMethodValue） */
  paymentMethod: string;
  /** 结算时间戳（ms），用于 lastVisitAt */
  checkoutAt: number;
  /** 消费摘要（如商品清单简述） */
  itemsSummary?: string;
}

/**
 * 空间支付方式 → 营销消费支付方式映射。
 * 营销侧枚举仅 balance/cash/wechat/alipay/mixed，空间侧 card 与团购券统一归入 cash。
 */
const SPACE_TO_MARKETING_PAY_TYPE: Record<string, MarketingPayTypeValue> = {
  cash: 'cash',
  wechat: 'wechat',
  alipay: 'alipay',
  card: 'cash',
  groupon_voucher: 'cash',
};

/**
 * 跨域联动服务：把空间管理（非餐饮）结算写入营销中心会员体系。
 *
 * 目标：空间顾客在结算时按「门店 + 手机号」自动创建/关联 MarketingCustomer，
 * 并把结算实收金额全额计入累计消费（totalSpent）、消费次数（visitCount + 1）、
 * 最后消费时间（lastVisitAt）与会员等级（tier），同时写入 marketing_consumptions 流水。
 *
 * 与餐饮扫码点餐（resolveActiveCustomer）形成对称链路，保证两类账号在
 * marketing-customers 页面都可以联动展示。
 */
@Injectable()
export class MarketingConsumptionLinkService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cacheInvalidatorService: CacheInvalidatorService,
  ) {}

  /**
   * 在事务内联动空间结算消费（DB 写入部分）。
   *
   * 约束：
   * - 优先按 customerId 定位档案；未传 customerId 时回落手机号匹配（与识别接口一致取最新档 id desc）
   * - 结算金额 <= 0 → 跳过（纯退款/纯抵扣不记消费，避免次数虚增）
   */
  async linkSpaceSettlementConsumption(
    tx: Prisma.TransactionClient,
    params: LinkSpaceSettlementConsumptionParams,
  ): Promise<void> {
    const phone = normalizePhone(params.guestPhone);
    if (!params.customerId && !phone) return;

    const amountCents = Money.fromInputYuan(
      params.totalRevenueYuan,
    ).toDbCents();
    if (amountCents <= 0) return;

    const customerId = await this.resolveLinkedCustomer(
      tx,
      params,
      phone,
      amountCents,
    );
    if (customerId === null) return;

    const balancePaidCents = Money.fromInputYuan(
      Math.max(0, params.balancePaidYuan ?? 0),
    ).toDbCents();
    await tx.marketingConsumption.create({
      data: {
        storeId: params.storeId,
        customerId,
        amount: amountCents,
        balancePaid: balancePaidCents,
        pointsDeducted: 0,
        payType:
          balancePaidCents >= amountCents
            ? 'balance'
            : this.mapPaymentMethod(params.paymentMethod),
        itemsSummary: params.itemsSummary?.trim() || null,
      },
    });

    // tier 仍以 marketing_consumptions 实时 SUM 为基准（不读 totalSpent 物化字段），
    // 阈值仍读门店会员等级设置；两者合并为 1 条 SQL 往返，减少结算主事务内往返。
    const { totalAmountCents, thresholds } =
      await queryCustomerSpendSumAndTierThresholds(
        tx,
        customerId,
        params.storeId,
      );
    const newTier = calcCustomerTier(totalAmountCents, thresholds) as never;
    await tx.marketingCustomer.update({
      where: { id: customerId },
      data: { tier: newTier },
    });
  }

  /**
   * 空间结算提交后失效营销中心衍生缓存（overview / 顾客列表 / 顾客详情）。
   * 应在事务提交成功后、事务外调用。
   */
  async invalidateMarketingDerived(storeId: number): Promise<void> {
    // 顾客列表 / 详情 / 概览 / club 快照由统一失效器一次遍历清掉，
    // 避免同两个模式被重复 SCAN。
    await Promise.all([
      this.cacheInvalidatorService.invalidateMarketingOverview(storeId),
      // 该联动会写 totalSpent / visitCount / lastVisitAt / tier，C 端会员快照
      // 与会员中心列表同以这些字段为事实源，漏删会导致等级与活跃读数陈旧
      this.cacheInvalidatorService.invalidateMarketingCustomerDerived(storeId),
      this.cacheInvalidatorService.invalidateMembersDerived(storeId),
    ]);
  }

  /** 优先按开台 customerId 定位并累加消费指标；落空再按手机号匹配或新建档案 */
  private async resolveLinkedCustomer(
    tx: Prisma.TransactionClient,
    params: LinkSpaceSettlementConsumptionParams,
    phone: string | null,
    amountCents: number,
  ): Promise<number | null> {
    if (params.customerId != null) {
      const byId = await tx.marketingCustomer.findFirst({
        where: {
          id: params.customerId,
          storeId: params.storeId,
          deletedAt: null,
        },
        select: { id: true },
      });
      if (byId) {
        await this.touchCustomerMetrics(
          tx,
          byId.id,
          amountCents,
          params.checkoutAt,
        );
        return byId.id;
      }
    }

    if (!phone) return null;
    const existing = await tx.marketingCustomer.findFirst({
      where: { storeId: params.storeId, phone, deletedAt: null },
      orderBy: { id: 'desc' },
      select: { id: true },
    });
    if (existing) {
      await this.touchCustomerMetrics(
        tx,
        existing.id,
        amountCents,
        params.checkoutAt,
      );
      return existing.id;
    }

    const created = await tx.marketingCustomer.create({
      data: {
        storeId: params.storeId,
        name: params.guestName?.trim() || '空间顾客',
        phone,
        totalSpent: amountCents,
        visitCount: 1,
        lastVisitAt: new Date(params.checkoutAt),
      },
    });
    return created.id;
  }

  private async touchCustomerMetrics(
    tx: Prisma.TransactionClient,
    customerId: number,
    amountCents: number,
    checkoutAt: number,
  ): Promise<void> {
    await tx.marketingCustomer.update({
      where: { id: customerId },
      data: {
        totalSpent: { increment: amountCents },
        visitCount: { increment: 1 },
        lastVisitAt: new Date(checkoutAt),
      },
    });
  }

  private mapPaymentMethod(paymentMethod: string): MarketingPayTypeValue {
    return SPACE_TO_MARKETING_PAY_TYPE[paymentMethod] ?? 'cash';
  }
}
