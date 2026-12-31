// 团购券订单上下文解析与金额预计算：商品/门店/顾客校验 + 活动优惠 + 积分抵扣（金额全部后端计算）
import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { ClubOrderPromotionsService } from '../orders/club-order-promotions.service';
import { resolvePointsDeduction } from '../orders/club-order-points.utils';
import type { AuthenticatedUser } from '../../purely-profit/auth/strategies/jwt.strategy';
import {
  CLUB_VOUCHER_CUSTOMER_NOT_FOUND_MESSAGE,
  CLUB_VOUCHER_PACKAGE_NOT_AVAILABLE_MESSAGE,
  CLUB_VOUCHER_PRODUCT_NOT_FOUND_MESSAGE,
  CLUB_VOUCHER_PRODUCT_NOT_VOUCHER_MESSAGE,
  CLUB_VOUCHER_SPACE_PACKAGE_DISABLED_MESSAGE,
} from './club-voucher-orders.constants';
import {
  assertVoucherPackageFeasible,
  loadCurrentVoucherPackageSnapshot,
  type ClubVoucherPackageSnapshot,
} from './club-voucher-order-package.helper';
import {
  assertSpacePackagePurchaseQuantity,
  loadCurrentVoucherSpacePackageSnapshot,
  type ClubVoucherSpacePackageSnapshot,
} from './club-voucher-order-space-package.helper';
import { assertSpacePackageFeasibleForOrder } from './club-voucher-order-space-package-feasibility.helper';
import { resolveClubProductCatalogScope } from '../products/club-product-scope';
import {
  CLUB_VOUCHER_ERROR_CODE,
  clubVoucherError,
} from './club-voucher-orders.errors';

/** 团购券下单上下文（门店/顾客/商品摘要） */
export interface ClubVoucherOrderContext {
  store: { id: number; name: string };
  /** 顾客档案（balance：储值余额，分；用于余额支付充足性判断） */
  customer: { id: number; balance: number };
  /** 当前登录者 ID（会员等级折扣的顾客档案定位用，两层锚定的权威层） */
  clubUserId: number;
  /** 用户手机号（会员等级折扣率查询用，作为锚点落空时的无主档案认领依据） */
  phone: string;
  product: {
    id: number;
    name: string;
    /** 商品分类名（团购券类型，如小包/中包；下单时快照到订单） */
    categoryName: string | null;
    price: number;
    originalPrice: number | null;
    /** 成本价（分，下单时快照用于利润统计） */
    costPrice: number | null;
    image: string | null;
    stock: number;
    personCount: number | null;
    validDays: number | null;
    /** 券用途：与当前门店业态目录一致 */
    usage: 'space' | 'scan_ordering';
    /** 当前套餐模板版本号（非套餐券为 0） */
    packageVersion: number;
    /** 当前套餐模板版本记录 ID（非套餐券为空） */
    packageVersionId: number | null;
    /** 套餐类型：none=普通券 / space_fixed=空间套餐 / catering_fixed=餐饮固定套餐 */
    packageKind: 'none' | 'space_fixed' | 'catering_fixed';
    /** 餐饮固定套餐模板快照（非餐饮套餐/普通券为 null） */
    packageSnapshot: ClubVoucherPackageSnapshot | null;
    /** 空间套餐版本快照（普通券/餐饮套餐为 null） */
    spacePackageSnapshot: ClubVoucherSpacePackageSnapshot | null;
    /** 开台计费配置（普通空间券购券时写入订单计费快照） */
    billingMode?: string;
    hourlyRate?: number | null;
    countdownMinutes?: number | null;
    countdownPrice?: number | null;
    autoCheckout?: boolean;
  };
}

/** 团购券下单上下文解析入参（controller 传入完整 ClubCurrentContext，兼容子集结构） */
export interface ClubVoucherOrderContextInput {
  user: AuthenticatedUser;
  store: { id: number; name: string; businessMode?: string | null };
}

/** 团购券订单金额拆解（全部后端计算；preview 与建单共用 resolvePricing） */
export interface ClubVoucherPricing {
  /** 原价小计（分）= (originalPrice ?? price) × 数量，仅用于展示与计算总优惠 */
  originalAmountFen: number;
  /** 总优惠金额（分）= 原价小计 − 实付金额（含原价与会员售价差、折扣优惠、满减与积分抵扣） */
  discountAmountFen: number;
  /** 实付金额（分）= 满减后金额 − 积分抵扣金额（支付/扣余额口径） */
  paidAmountFen: number;
  /** 积分抵扣金额（分） */
  pointsDeductFen: number;
  /** 实际扣减积分个数 */
  pointsUsed: number;
  /** 会员售价小计（分）= 商品 product.price × 数量 */
  memberAmountFen: number;
  /** 满减前小计（分）= 竞争胜出单价 × 数量（等级折后单价或活动折后单价，取更低者） */
  afterDiscountAmountFen: number;
  /** 整单满减减免金额（分）：满减活动同店启用唯一至多一个，满足门槛减一次固定金额 */
  reduceFen: number;
  /** 生效满减规则（门槛分/减免分），用于生成“满xxx减xxx”标签 */
  reduceRules: Array<{ thresholdFen: number; reduceAmountFen: number }>;
  /** 活动理论折扣优惠金额（分）= (product.price − 活动折后单价) × 数量；memberWins=true 时不代表实际扣减 */
  promotionDiscountFen: number;
  /** 活动竞争胜者的类型（即使被等级折扣覆盖仍返回活动值，展示是否生效须看 memberWins） */
  promotionType: string | null;
  /** 活动竞争胜者的标签（同上，被覆盖时仍返回） */
  promotionTag: string | null;
  /** 活动竞争胜者的折扣率（0-100 数值；被覆盖时仍返回活动值） */
  discountRate: number | null;
  /** 会员等级折扣率（0-1 小数，无折扣为 null） */
  memberDiscountRate: number | null;
  /** 会员等级折扣是否在竞争中胜出（活动被覆盖）；true 时活动行划线展示 */
  memberWins: boolean;
}

@Injectable()
export class ClubVoucherOrderContextService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clubOrderPromotionsService: ClubOrderPromotionsService,
    private readonly configService: ConfigService,
  ) {}

  /**
   * 定位**当前登录者本人**在本店的顾客档案。
   *
   * 两步都不能少，顺序也不能反：
   *
   * 1. `(storeId, clubUserId)` —— 权威锚点。账号与档案一一对应，不受手机号变化
   *    （换绑后旧号可能被他人注册）影响。
   * 2. 锚点落空才降级到手机号，且**必须限定该档案 `clubUserId` 为 null**。
   *
   * 第 2 步的 null 限定是关键：同一门店可能存在两条相同手机号的档案，其中一条
   * 属于他人。不限定的话 `findFirst` 命中哪条并不确定，会把别人的储值余额当成
   * 自己的。宁可让无主档案继续无主，也不能认错人。
   *
   * 兜底面向的是历史无主档案（早期建档未写入 clubUserId 的那一批），
   * 新数据都会带 clubUserId，终态会全部收敛到第 1 步。
   */
  private async resolveOwnCustomer(params: {
    storeId: number;
    clubUserId: number;
    phone: string;
  }): Promise<{ id: number; balance: number } | null> {
    const bound = await this.prisma.marketingCustomer.findFirst({
      where: {
        storeId: params.storeId,
        clubUserId: params.clubUserId,
        deletedAt: null,
      },
      select: { id: true, balance: true },
    });
    if (bound) {
      return bound;
    }

    return this.prisma.marketingCustomer.findFirst({
      where: {
        storeId: params.storeId,
        phone: params.phone,
        clubUserId: null,
        deletedAt: null,
      },
      select: { id: true, balance: true },
    });
  }

  /** 校验当前门店与下单门店一致，并加载团购券商品（type=voucher）与顾客档案 */
  async resolveContext(
    currentContext: ClubVoucherOrderContextInput,
    dto: { storeId: number; productId: number },
  ): Promise<ClubVoucherOrderContext> {
    if (currentContext.store.id !== dto.storeId) {
      throw new BadRequestException(
        clubVoucherError(
          CLUB_VOUCHER_ERROR_CODE.RULE_STORE_CHANGED,
          '当前门店已切换，请刷新页面后重试',
        ),
      );
    }

    const catalogScope = resolveClubProductCatalogScope({
      businessMode: currentContext.store.businessMode,
    });
    const [customer, product] = await Promise.all([
      this.resolveOwnCustomer({
        storeId: currentContext.store.id,
        clubUserId: currentContext.user.id,
        phone: currentContext.user.phone,
      }),
      this.prisma.marketingProduct.findFirst({
        where: {
          id: dto.productId,
          storeId: currentContext.store.id,
          isActive: true,
        },
        select: {
          id: true,
          name: true,
          price: true,
          originalPrice: true,
          costPrice: true,
          image: true,
          stock: true,
          personCount: true,
          validDays: true,
          type: true,
          usage: true,
          packageVersion: true,
          billingMode: true,
          hourlyRate: true,
          countdownMinutes: true,
          countdownPrice: true,
          autoCheckout: true,
          // 分类名快照：商家端查看订单页展示“类型（如小包/中包）”
          category: { select: { name: true } },
        },
      }),
    ]);

    if (!customer) {
      throw new NotFoundException(
        clubVoucherError(
          CLUB_VOUCHER_ERROR_CODE.RESOURCE_CUSTOMER_NOT_FOUND,
          CLUB_VOUCHER_CUSTOMER_NOT_FOUND_MESSAGE,
        ),
      );
    }
    if (!product) {
      throw new NotFoundException(
        clubVoucherError(
          CLUB_VOUCHER_ERROR_CODE.RESOURCE_PRODUCT_NOT_FOUND,
          CLUB_VOUCHER_PRODUCT_NOT_FOUND_MESSAGE,
        ),
      );
    }
    if (product.type !== 'voucher') {
      throw new BadRequestException(
        clubVoucherError(
          CLUB_VOUCHER_ERROR_CODE.RULE_PRODUCT_NOT_VOUCHER,
          CLUB_VOUCHER_PRODUCT_NOT_VOUCHER_MESSAGE,
        ),
      );
    }
    // 用途必须与当前门店业态目录一致：餐饮固定套餐与非餐饮/空间券互不可见
    if (product.usage !== catalogScope.usage) {
      throw new NotFoundException(
        clubVoucherError(
          CLUB_VOUCHER_ERROR_CODE.RESOURCE_PRODUCT_NOT_FOUND,
          CLUB_VOUCHER_PRODUCT_NOT_FOUND_MESSAGE,
        ),
      );
    }

    let packageSnapshot: ClubVoucherPackageSnapshot | null = null;
    let spacePackageSnapshot: ClubVoucherSpacePackageSnapshot | null = null;
    let packageKind: ClubVoucherOrderContext['product']['packageKind'] = 'none';
    let packageVersionId: number | null = null;
    if (catalogScope.isCatering) {
      packageKind = 'catering_fixed';
      const snapshot = await loadCurrentVoucherPackageSnapshot(
        this.prisma,
        product.id,
        product.packageVersion,
      );
      if (!snapshot || snapshot.items.length === 0) {
        throw new BadRequestException(
          clubVoucherError(
            CLUB_VOUCHER_ERROR_CODE.RULE_PACKAGE_NOT_AVAILABLE,
            CLUB_VOUCHER_PACKAGE_NOT_AVAILABLE_MESSAGE,
          ),
        );
      }
      await assertVoucherPackageFeasible(
        this.prisma,
        currentContext.store.id,
        snapshot,
      );
      packageSnapshot = snapshot;
      packageVersionId = snapshot.versionId;
    } else if (product.usage === 'space' && product.packageVersion > 0) {
      this.assertSpacePackageSaleEnabled();
      packageKind = 'space_fixed';
      const snapshot = await loadCurrentVoucherSpacePackageSnapshot(
        this.prisma,
        product.id,
        product.packageVersion,
      );
      if (!snapshot) {
        throw new BadRequestException(
          clubVoucherError(
            CLUB_VOUCHER_ERROR_CODE.RULE_PACKAGE_NOT_AVAILABLE,
            CLUB_VOUCHER_PACKAGE_NOT_AVAILABLE_MESSAGE,
          ),
        );
      }
      spacePackageSnapshot = snapshot;
      packageVersionId = snapshot.versionId;
    }

    const effectivePackageSnapshot = packageSnapshot ?? spacePackageSnapshot;
    return {
      store: {
        id: currentContext.store.id,
        name: currentContext.store.name,
      },
      customer,
      clubUserId: currentContext.user.id,
      phone: currentContext.user.phone,
      product: {
        id: product.id,
        name: product.name,
        categoryName: product.category?.name ?? null,
        price: product.price,
        originalPrice: product.originalPrice,
        costPrice: product.costPrice,
        image: product.image,
        stock: product.stock,
        personCount:
          effectivePackageSnapshot?.personCount ?? product.personCount,
        validDays: effectivePackageSnapshot?.validDays ?? product.validDays,
        usage: product.usage,
        packageVersion: product.packageVersion,
        packageVersionId,
        packageKind,
        packageSnapshot,
        spacePackageSnapshot,
        billingMode: product.billingMode,
        hourlyRate: product.hourlyRate,
        countdownMinutes: product.countdownMinutes,
        countdownPrice: product.countdownPrice,
        autoCheckout: product.autoCheckout,
      },
    };
  }

  /** 空间套餐总开关：关闭只拦新售（报价/下单），已售券查询/开台/核对/退款不受影响 */
  private assertSpacePackageSaleEnabled(): void {
    const enabled = this.configService.get<boolean>('spacePackage.enabled');
    if (enabled === false) {
      throw new BadRequestException(
        clubVoucherError(
          CLUB_VOUCHER_ERROR_CODE.RULE_PACKAGE_NOT_AVAILABLE,
          CLUB_VOUCHER_SPACE_PACKAGE_DISABLED_MESSAGE,
        ),
      );
    }
  }

  /**
   * 空间套餐报价/购券前校验：限购份数 + 当前门店可履约性（只读预检，不预占实物库存）。
   * 餐饮套餐与普通券不走这里，保持原链路。
   */
  async assertSpacePackageOrderable(
    context: ClubVoucherOrderContext,
    purchaseQuantity: number,
  ): Promise<void> {
    if (
      context.product.packageKind !== 'space_fixed' ||
      !context.product.spacePackageSnapshot
    ) {
      return;
    }
    const snapshot = context.product.spacePackageSnapshot;
    assertSpacePackagePurchaseQuantity(snapshot, purchaseQuantity);
    await assertSpacePackageFeasibleForOrder(
      this.prisma,
      context.store.id,
      snapshot,
      purchaseQuantity,
    );
  }

  /**
   * 计算团购券订单金额（preview 与建单共用）：
   * product.price（会员售价）→ 等级折后单价与活动折后单价竞争取低 → 整单满减（活动至多一个，达标减一次）→ 积分抵扣。
   */
  async resolvePricing(
    context: ClubVoucherOrderContext,
    quantity: number,
    usePoints: boolean,
  ): Promise<ClubVoucherPricing> {
    // 定价上下文与会员等级折扣率互不依赖：并行预加载，省一次串行往返；
    // 活动快照同时供行级定价与订单级满减复用，保证同请求口径一致。
    const [pricingContext, memberDiscountRate] = await Promise.all([
      this.clubOrderPromotionsService.preloadPricingContext(
        context.store.id,
        context.customer.id,
      ),
      this.clubOrderPromotionsService.resolveMemberDiscountRate(
        context.store.id,
        context.clubUserId,
        context.phone,
      ),
    ]);
    const pricing = await this.clubOrderPromotionsService.resolvePricing(
      context.store.id,
      context.customer.id,
      context.product.price,
      { skipReduce: true, context: pricingContext },
    );
    // 竞争模型（与 purelyClub 服务订单预览一致）：会员等级折扣 vs 活动折扣，取更低者生效
    const effectiveMemberRate =
      memberDiscountRate != null && memberDiscountRate < 1
        ? memberDiscountRate
        : 1;
    const memberPriceFen = Math.round(
      context.product.price * effectiveMemberRate,
    );
    const activityPriceFen = pricing.amountFenBeforeReduce;
    const memberWins =
      effectiveMemberRate < 1 && memberPriceFen <= activityPriceFen;
    const bestPriceFen = Math.min(memberPriceFen, activityPriceFen);
    const beforeReduceTotalFen = bestPriceFen * quantity;
    // 整单满减：满减活动同店启用唯一（至多一个），基于满减前总额 beforeReduceTotalFen 判门槛；
    // 满足门槛减一次固定金额，不随购买数量翻倍。
    const reduceDetail =
      await this.clubOrderPromotionsService.resolveOrderReduceDetail(
        context.store.id,
        beforeReduceTotalFen,
        pricingContext.promotions,
      );
    const orderReduceFen = reduceDetail.totalReduceFen;
    const afterReduceTotalFen = Math.max(
      beforeReduceTotalFen - orderReduceFen,
      0,
    );

    const { pointsDeductFen, pointsUsed } = await resolvePointsDeduction(
      this.prisma,
      context.store.id,
      context.customer.id,
      afterReduceTotalFen,
      usePoints,
    );
    const paidAmountFen = Math.max(afterReduceTotalFen - pointsDeductFen, 0);
    const originalAmountFen =
      (context.product.originalPrice ?? context.product.price) * quantity;

    return {
      originalAmountFen,
      // 统一为「原价 - 实付」完整优惠口径，与建单落库保持同一事实
      // （会员等级折扣胜出时不再沿用活动折扣口径导致回传值与实付差额矛盾）
      discountAmountFen: Math.max(originalAmountFen - paidAmountFen, 0),
      paidAmountFen,
      pointsDeductFen,
      pointsUsed,
      memberAmountFen: context.product.price * quantity,
      afterDiscountAmountFen: beforeReduceTotalFen,
      reduceFen: orderReduceFen,
      reduceRules: reduceDetail.reduceRules,
      promotionDiscountFen: pricing.promotionDiscountAmountFen * quantity,
      promotionType: pricing.promotionType,
      promotionTag: pricing.promotionTag,
      discountRate: pricing.discountRate,
      memberDiscountRate,
      memberWins,
    };
  }

  /** 查询商品实时库存（支付确认/退款回补时以商品当前库存为准） */
  async findProductStock(tx: Prisma.TransactionClient, productId: number) {
    return tx.marketingProduct.findUnique({
      where: { id: productId },
      select: {
        id: true,
        name: true,
        price: true,
        originalPrice: true,
        stock: true,
      },
    });
  }
}
