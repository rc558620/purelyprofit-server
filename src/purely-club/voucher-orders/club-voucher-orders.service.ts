// 团购券订单聚合服务：对外编排创建/列表/详情/核销/退款/支付确认
import { BadRequestException, Injectable } from '@nestjs/common';
import { Money } from '../../shared/money.utils';
import { assertExpandedPackageWithinManualEntryLimits } from '../../purely-profit/marketing/marketing-package.validator';
import { ClubOrderPreviewBreakdownService } from '../orders/club-order-preview-breakdown.service';
import type { ClubCurrentContext } from '../stores/club-stores.types';
import { ClubVoucherOrderContextService } from './club-voucher-order-context.service';
import { ClubVoucherOrderPaymentService } from './club-voucher-order-payment.service';
import { ClubVoucherOrderQueryService } from './club-voucher-order-query.service';
import { ClubVoucherOrderRefundService } from './club-voucher-order-refund.service';
import { ClubVoucherOrderVerifyService } from './club-voucher-order-verify.service';
import { ClubVoucherOrderWechatVerifyService } from './club-voucher-order-wechat-verify.service';
import { buildVoucherOrderQuoteVersion } from './club-voucher-order-quote.helper';
import {
  CLUB_VOUCHER_ERROR_CODE,
  clubVoucherError,
} from './club-voucher-orders.errors';
import { CLUB_VOUCHER_STOCK_NOT_ENOUGH_MESSAGE } from './club-voucher-orders.constants';
import type {
  ClubVoucherOrderDetailDto,
  ClubVoucherOrderListResponseDto,
  ClubVoucherOrderPreviewResponseDto,
  ClubVoucherOrderResponseDto,
  ClubVoucherOrderStatusQueryDto,
  CreateClubVoucherOrderDto,
  PreviewClubVoucherOrderDto,
} from './dto/club-voucher-order.dto';

@Injectable()
export class ClubVoucherOrdersService {
  constructor(
    private readonly contextService: ClubVoucherOrderContextService,
    private readonly paymentService: ClubVoucherOrderPaymentService,
    private readonly queryService: ClubVoucherOrderQueryService,
    private readonly verifyService: ClubVoucherOrderVerifyService,
    private readonly wechatVerifyService: ClubVoucherOrderWechatVerifyService,
    private readonly refundService: ClubVoucherOrderRefundService,
    private readonly breakdownService: ClubOrderPreviewBreakdownService,
  ) {}

  /** 预计算团购券订单价格（不创建订单） */
  async previewVoucherOrder(
    currentContext: ClubCurrentContext,
    dto: PreviewClubVoucherOrderDto,
  ): Promise<ClubVoucherOrderPreviewResponseDto> {
    const context = await this.contextService.resolveContext(
      currentContext,
      dto,
    );
    const quantity = dto.quantity ?? 1;
    const personCount = dto.personCount ?? context.product.personCount ?? 1;
    const packageSnapshot = context.product.packageSnapshot ?? null;
    const spacePackageSnapshot = context.product.spacePackageSnapshot ?? null;
    // 空间套餐：报价前校验限购份数与当前门店可履约性（只读预检，不预占实物库存）
    if (spacePackageSnapshot) {
      await this.contextService.assertSpacePackageOrderable(context, quantity);
    } else if (packageSnapshot) {
      // 与建单同一口径：按购买份数展开后不能超过手录单行数/单行数量上限
      assertExpandedPackageWithinManualEntryLimits(
        packageSnapshot.items,
        quantity,
      );
    }
    const pricing = await this.contextService.resolvePricing(
      context,
      quantity,
      dto.usePoints === true,
    );
    // 与建单同一口径：库存不足时预览也直接拒绝，避免预览通过后建单失败
    if (context.product.stock < quantity) {
      throw new BadRequestException(
        clubVoucherError(
          CLUB_VOUCHER_ERROR_CODE.RULE_STOCK_NOT_ENOUGH,
          CLUB_VOUCHER_STOCK_NOT_ENOUGH_MESSAGE,
        ),
      );
    }
    // 优惠拆解展示行：与服务商品 preview 同口径（会员售价/等级折扣划线/活动折扣/满减/小计）
    const breakdownItems = this.breakdownService.build({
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
    // 余额支付充足性：由后端按顾客实时余额与实付金额判断，前端仅展示。
    // 提示文案同服务订单 preview 口径（含当前余额与需支付金额），
    // 否则券商品在「去充值」弹窗里只能显示无金额的兜底文案。
    const balanceEnough = context.customer.balance >= pricing.paidAmountFen;
    const insufficientBalanceMessage = balanceEnough
      ? null
      : `当前余额 ¥${Money.fromDbCents(context.customer.balance).toFixedOutputYuan()}，本次需支付 ¥${Money.fromDbCents(pricing.paidAmountFen).toFixedOutputYuan()}，请先充值`;
    const quoteVersion = buildVoucherOrderQuoteVersion({
      storeId: context.store.id,
      productId: context.product.id,
      productPrice: context.product.price,
      packageVersionId:
        context.product.packageVersionId ??
        context.product.packageSnapshot?.versionId ??
        context.product.spacePackageSnapshot?.versionId ??
        null,
      packageVersion: context.product.packageVersion,
      quantity,
      personCount,
      usePoints: dto.usePoints === true,
      pricing,
      billingMode: context.product.billingMode ?? null,
      hourlyRate: context.product.hourlyRate ?? null,
      countdownMinutes: context.product.countdownMinutes ?? null,
      countdownPrice: context.product.countdownPrice ?? null,
      autoCheckout: context.product.autoCheckout ?? null,
    });
    return {
      originalAmountFen: pricing.originalAmountFen,
      discountAmountFen: pricing.discountAmountFen,
      paidAmountFen: pricing.paidAmountFen,
      pointsDeductFen: pricing.pointsDeductFen,
      pointsUsed: pricing.pointsUsed,
      personCount,
      balanceEnough,
      insufficientBalanceMessage,
      memberAmountFen: pricing.memberAmountFen,
      afterDiscountAmountFen: pricing.afterDiscountAmountFen,
      reduceFen: pricing.reduceFen,
      promotionDiscountFen: pricing.promotionDiscountFen,
      promotionType: pricing.promotionType,
      promotionTag: pricing.promotionTag,
      discountRate: pricing.discountRate,
      memberDiscountRate: pricing.memberDiscountRate,
      breakdownItems,
      quoteVersion,
      packageVersion: context.product.packageVersion,
      packageKind:
        context.product.packageKind ??
        (context.product.packageSnapshot
          ? 'catering_fixed'
          : context.product.spacePackageSnapshot
            ? 'space_fixed'
            : 'none'),
    };
  }

  /** 按幂等键只读查询本人已创建的团购券订单（前端确认原单结果使用，不创建新单） */
  async findVoucherOrderByIdempotencyKey(
    currentContext: ClubCurrentContext,
    idempotencyKey?: string,
  ): Promise<{ found: boolean; orderNo?: string; status?: string }> {
    const order = await this.paymentService.findOrderByIdempotencyKey(
      currentContext.user.id,
      idempotencyKey,
    );
    if (!order) {
      return { found: false };
    }
    return { found: true, orderNo: order.orderNo, status: order.status };
  }

  /**
   * 终止旧购买意图：标记旧幂等键已中止并复查是否已有订单。
   * 前端在查不到原单、准备换新键重新下单前调用，避免迟到的旧请求继续扣款。
   */
  terminateVoucherOrderIntent(
    currentContext: ClubCurrentContext,
    idempotencyKey?: string,
  ): Promise<{
    found: boolean;
    terminated: boolean;
    orderNo?: string;
    status?: string;
  }> {
    return this.paymentService.terminateOrderIntent(
      currentContext.user.id,
      idempotencyKey,
    );
  }

  /** 创建团购券订单草稿（支付成功后生成券码） */
  createVoucherOrder(
    currentContext: ClubCurrentContext,
    dto: CreateClubVoucherOrderDto,
    idempotencyKey?: string,
  ): Promise<ClubVoucherOrderResponseDto> {
    return this.paymentService.createVoucherOrder(
      currentContext,
      dto,
      idempotencyKey,
    );
  }

  /** 确认支付成功（开发态兜底） */
  async confirmVoucherOrderPaid(
    currentContext: ClubCurrentContext,
    orderNo: string,
  ): Promise<ClubVoucherOrderResponseDto> {
    const draft = await this.paymentService.confirmOrderPaid(
      currentContext,
      orderNo,
    );
    return {
      id: draft.id,
      orderNo: draft.orderNo,
      voucherCode: draft.voucherCode ?? undefined,
      status: draft.status,
      amountFen: draft.amountFen,
    };
  }

  /** 微信回调确认支付成功（按订单号路由） */
  async confirmVoucherOrderPaidByCallback(
    orderNo: string,
    params: { amountFen: number; transactionId?: string; paidAtMs?: number },
  ): Promise<ClubVoucherOrderResponseDto & { orderType: 'voucher' }> {
    const draft = await this.paymentService.confirmOrderPaidByCallback(
      orderNo,
      params,
    );
    return {
      id: draft.id,
      orderNo: draft.orderNo,
      orderType: 'voucher',
      voucherCode: draft.voucherCode ?? undefined,
      status: draft.status,
      amountFen: draft.amountFen,
    };
  }

  /** 我的团购券订单列表（游标分页） */
  listVoucherOrders(
    currentContext: ClubCurrentContext,
    query: { status?: string; limit?: number; cursor?: string },
  ): Promise<ClubVoucherOrderListResponseDto> {
    return this.queryService.listVoucherOrders(currentContext, query);
  }

  /**
   * 团购券订单详情。
   *
   * verify=true 时先回微信侧核对并补落账，再读本地详情：
   * 前端在拉起支付后结果未知（unknown）时用这个入口确认用户是否已扣款。
   */
  async getVoucherOrderDetail(
    currentContext: ClubCurrentContext,
    orderNo: string,
    query?: ClubVoucherOrderStatusQueryDto,
  ): Promise<ClubVoucherOrderDetailDto> {
    if (query?.verify === true) {
      await this.wechatVerifyService.verifyAndSettle(
        currentContext.user.id,
        orderNo,
      );
    }

    return this.queryService.getVoucherOrderDetail(currentContext, orderNo);
  }

  /**
   * 顾客取消未支付订单：关闭微信侧订单并释放库存/积分预占，
   * 让顾客立即重试时不会被原单占住最后一份库存；返回原单最新状态供前端判断结局。
   */
  cancelUnpaidVoucherOrder(
    currentContext: ClubCurrentContext,
    orderNo: string,
  ): Promise<{ orderNo: string; released: boolean; status: string }> {
    return this.wechatVerifyService.cancelUnpaidForUser(
      currentContext.user.id,
      orderNo,
    );
  }

  /** 用户端立即核销 */
  verifyVoucherOrder(
    currentContext: ClubCurrentContext,
    orderNo: string,
  ): Promise<{ orderNo: string; status: 'used'; verifyAt: string }> {
    return this.verifyService.verifyVoucherOrder(currentContext, orderNo);
  }

  /** 用户端退款 */
  refundVoucherOrder(
    currentContext: ClubCurrentContext,
    orderNo: string,
  ): Promise<{
    orderNo: string;
    status: 'refunded';
    refundAt: string;
    refundAmountFen: number;
  }> {
    return this.refundService.refundVoucherOrder(currentContext, orderNo);
  }
}
