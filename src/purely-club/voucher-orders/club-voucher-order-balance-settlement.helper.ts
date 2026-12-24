// 团购券支付成功落账（事务内）：会员消费流水 + 顾客指标（累计消费/到店次数/等级）
// 统一覆盖微信、余额、积分抵扣与零元支付；余额渠道额外扣减储值余额、赠送消费积分。
import { BadRequestException, Logger } from '@nestjs/common';
import {
  CLUB_VOUCHER_ERROR_CODE,
  clubVoucherError,
} from './club-voucher-orders.errors';
import type { Prisma } from '@prisma/client';
import { Money } from '../../shared/money.utils';
import { awardPointsForSettlement } from '../orders/club-order-settlement-points.utils';
import { debitCustomerBalance } from '../payments/club-balance-settlement.utils';
import { isBalancePaymentChannel } from '../payments/club-payment-channels.constants';
import { applyCustomerMetrics } from '../shared/club-customer-metrics.helper';
import type { VoucherBalanceSettlementOrder } from './club-voucher-order-payment.types';
import { CLUB_VOUCHER_CUSTOMER_NOT_FOUND_MESSAGE } from './club-voucher-orders.constants';

const logger = new Logger('ClubVoucherOrderBalanceSettlement');

/** 团购券支付落账（事务内执行）：扣余额（仅余额渠道）→ 记会员消费 → 更新顾客指标 → 余额渠道赠送积分 */
export async function settleVoucherOrderPayment(
  tx: Prisma.TransactionClient,
  order: VoucherBalanceSettlementOrder,
  customerId: number,
): Promise<void> {
  const isBalance = isBalancePaymentChannel(order.paymentChannel);
  const customer = await tx.marketingCustomer.findFirst({
    where: { id: customerId, storeId: order.storeId, deletedAt: null },
    select: { id: true, totalSpent: true, balance: true },
  });
  if (!customer) {
    throw new BadRequestException(
      clubVoucherError(
        CLUB_VOUCHER_ERROR_CODE.RESOURCE_CUSTOMER_NOT_FOUND,
        CLUB_VOUCHER_CUSTOMER_NOT_FOUND_MESSAGE,
      ),
    );
  }

  // 余额扣减金额 = 订单实付金额（积分抵扣部分不占余额）
  const balancePaidFen = order.paidAmountFen;
  if (isBalance && customer.balance < balancePaidFen) {
    throw new BadRequestException(
      clubVoucherError(
        CLUB_VOUCHER_ERROR_CODE.RULE_BALANCE_INSUFFICIENT,
        `余额不足，当前余额 ¥${Money.fromDbCents(customer.balance).toFixedOutputYuan()}，需支付 ¥${Money.fromDbCents(balancePaidFen).toFixedOutputYuan()}`,
      ),
    );
  }

  // 消费总额 = 实付 + 积分抵扣（与支付方式无关；零元全额积分抵扣同样记消费）
  const consumptionAmountFen = balancePaidFen + order.pointsDeductFen;

  // ① 会员消费流水：所有支付渠道统一在支付成功落账时写入一次；
  //    orderNo 唯一索引兼作幂等兜底（重复落账整体回滚）。
  //    amount 为 0 的全额优惠单不写消费流水，避免退款冲减把未计入的次数减掉。
  if (consumptionAmountFen > 0) {
    await tx.marketingConsumption.create({
      data: {
        storeId: order.storeId,
        customerId,
        amount: consumptionAmountFen,
        balancePaid: isBalance ? balancePaidFen : 0,
        pointsDeducted: order.pointsDeductFen,
        // 积分侧事实源：与 pointsDeducted（金额分）配合可独立核对抵扣比例
        actualPointsDeducted: order.pointsUsed,
        payType: isBalance ? 'balance' : 'wechat',
        itemsSummary: order.productName,
        orderNo: order.orderNo,
        promotionId: null,
      },
    });
  }

  // ② 顾客指标（累计消费 / 到店次数 / 最近到店 / 等级）：
  //    余额渠道与扣款同一条 UPDATE 原子完成；非余额渠道只更新指标、不动余额。
  if (isBalance) {
    await debitCustomerBalance(tx, {
      customerId,
      storeId: order.storeId,
      balancePaidFen,
      ...(consumptionAmountFen > 0
        ? { metrics: { settlementAmountFen: consumptionAmountFen } }
        : {}),
    });
  } else if (consumptionAmountFen > 0) {
    await applyCustomerMetrics(tx, {
      customerId,
      storeId: order.storeId,
      totalSpentDelta: consumptionAmountFen,
      visitCountDelta: 1,
      touchLastVisitAt: true,
    });
  }

  // ③ 赠送消费积分：保持既有口径仅余额支付赠送，并回写赠送积分快照
  if (isBalance) {
    const awardedPoints = await awardPointsForSettlement(
      tx,
      {
        storeId: order.storeId,
        description: order.productName,
        paidAmountFen: order.paidAmountFen,
      },
      customerId,
    );

    // 回写赠送积分快照：退款必须按「当时实际赠送」回收。
    // 不能退款时重算——积分规则开关或双倍积分活动可能已变化，重算会多退/少退。
    if (awardedPoints > 0) {
      await tx.clubVoucherOrder.update({
        where: { id: order.id },
        data: { pointsAwarded: awardedPoints },
      });
    }

    logger.log(
      `团购券余额支付结算: orderNo=${order.orderNo}, customerId=${customerId}, 扣款=${balancePaidFen}分, 赠送积分=${awardedPoints}`,
    );
  }
}
