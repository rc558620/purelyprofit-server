// 团购券退款回补：积分退回 + 库存回补 + 储值余额退回（退款与商家拒绝共用）
//
// 从 ClubVoucherOrderRefundService 抽出的原因：这三步是「把结算时的账反向冲回来」，
// 与「谁有资格退款 / 什么时候发起微信退款」是两件事；抽成无状态函数后，
// 两条退款链路必须走同一份回补逻辑，避免一处改了另一处漏改。
import { InternalServerErrorException, Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { applyCustomerMetrics } from '../shared/club-customer-metrics.helper';

const logger = new Logger('ClubVoucherOrderRefundRestore');

/** 退款/拒绝回补所需订单字段（结构上兼容 Prisma 的订单行） */
export interface RefundRestoreOrder {
  id: number;
  /** 业务订单号（异常留痕用） */
  orderNo: string;
  storeId: number;
  customerId: number | null;
  productId: number;
  productName: string;
  pointsUsed: number;
  quantity: number;
  /** 实付金额（分）；余额支付退款时原路退回该金额 */
  paidAmountFen: number;
  /** 结算时积分抵扣的金额（分）——消费流水 amount 含该部分，冲减时必须同口径 */
  pointsDeductFen: number;
  /** 结算时赠送的积分个数快照（退款时按此回收） */
  pointsAwarded: number;
}

/** 积分退回 + 库存回补（退款与商家拒绝共用，保证两侧链路一致） */
export async function restorePointsAndStock(
  tx: Prisma.TransactionClient,
  order: RefundRestoreOrder,
): Promise<void> {
  // 积分退回：实际扣减的积分回补到顾客积分账户，并记录流水（与扣减时 spend 流水对称，保证可审计）
  if (order.pointsUsed > 0 && order.customerId !== null) {
    await tx.marketingCustomer.update({
      where: { id: order.customerId },
      data: { points: { increment: order.pointsUsed } },
    });
    await tx.marketingPointsRecord.create({
      data: {
        storeId: order.storeId,
        customerId: order.customerId,
        amount: order.pointsUsed,
        type: 'earn' as const,
        description: `团购券退款返还积分（${order.productName}）`,
      },
    });
  }
  // 库存回补：商品被物理删除时不能静默跳过（否则退款成功但库存永久少一份），直接回滚整个退款事务
  const restoredProduct = await tx.marketingProduct.updateMany({
    where: { id: order.productId },
    data: { stock: { increment: order.quantity } },
  });
  if (restoredProduct.count !== 1) {
    logger.error(
      `团购券退款库存回补失败（商品不存在）: orderNo=${order.orderNo}, productId=${order.productId}`,
    );
    throw new InternalServerErrorException(
      '退款失败：团购商品已不存在，库存无法回补，请联系管理员处理',
    );
  }
}

/**
 * 余额/会员消费回补：储值余额退回（仅余额渠道）+ 累计消费/到店次数回退 + 回收结算时赠送的积分 + 等级重算，
 * 与 settleVoucherOrderPayment 完全对称（全渠道统一消费流水与指标口径）。
 *
 * 说明：lastVisitAt 不回退。它是「最近一次消费发生的时间」这一既成事实记录，
 * 而 totalSpent / visitCount / 积分属于账目额度，取消消费后必须账面回滚。
 */
export async function restoreVoucherBalance(
  tx: Prisma.TransactionClient,
  order: RefundRestoreOrder,
  channel: 'wechat' | 'balance' = 'balance',
): Promise<void> {
  if (order.customerId === null) return;

  const isBalance = channel === 'balance';
  const consumptionAmountFen = order.paidAmountFen + order.pointsDeductFen;

  // 是否回滚会员消费指标：
  // - 余额渠道：新旧链路都会记消费（历史流水可能没有 orderNo），一律回滚；
  // - 非余额渠道：只有新链路写了带 orderNo 的消费流水才回滚，避免历史微信券
  //   没有记过消费却在退款时倒扣会员指标。
  let shouldRestoreConsumption = isBalance && consumptionAmountFen > 0;
  if (!isBalance && consumptionAmountFen > 0) {
    const consumption = await tx.marketingConsumption.findFirst({
      where: { customerId: order.customerId, orderNo: order.orderNo },
      select: { id: true },
    });
    shouldRestoreConsumption = consumption !== null;
  }
  if (!shouldRestoreConsumption && order.pointsAwarded <= 0) return;

  const customer = await tx.marketingCustomer.findFirst({
    where: { id: order.customerId, storeId: order.storeId, deletedAt: null },
    select: { id: true, points: true },
  });
  // 找不到可回补的顾客档案时：
  // - 余额渠道且仍有实付余额需退回：必须让退款事务回滚，否则出现「已退款、余额未退」；
  // - 其余情况（仅指标/积分回收）记录告警后跳过，不阻塞资金退款。
  if (!customer) {
    if (isBalance && order.paidAmountFen > 0) {
      logger.error(
        `团购券退款余额回补失败（顾客档案不存在或已删除）: orderNo=${order.orderNo}, ` +
          `customerId=${order.customerId}, storeId=${order.storeId}, 应退=${order.paidAmountFen}分`,
      );
      throw new InternalServerErrorException(
        '退款失败：顾客档案不存在或已删除，储值余额无法原路退回，请联系管理员处理',
      );
    }
    logger.error(
      `团购券退款消费回补跳过（顾客档案不存在或已删除）: orderNo=${order.orderNo}, ` +
        `customerId=${order.customerId}, storeId=${order.storeId}`,
    );
    return;
  }

  // 回收结算时赠送的积分（与 awardPointsForSettlement 对称）。
  // 顾客可能已把赠送的积分花掉，此时按「现有积分」为上限回收，绝不扣成负数，差额留痕跟进。
  if (order.pointsAwarded > 0) {
    const refundablePoints = Math.min(order.pointsAwarded, customer.points);
    if (refundablePoints > 0) {
      const deducted = await tx.marketingCustomer.updateMany({
        where: { id: customer.id, points: { gte: refundablePoints } },
        data: { points: { decrement: refundablePoints } },
      });
      if (deducted.count === 1) {
        await tx.marketingPointsRecord.create({
          data: {
            storeId: order.storeId,
            customerId: customer.id,
            amount: -refundablePoints,
            type: 'spend' as const,
            description: `团购券退款回收赠送积分（${order.productName}）`,
          },
        });
      }
    }
    if (refundablePoints < order.pointsAwarded) {
      logger.error(
        `团购券退款赠送积分未能足额回收（顾客积分已被使用），请人工核对: ` +
          `orderNo=${order.orderNo}, customerId=${customer.id}, 应回收=${order.pointsAwarded}, 实回收=${refundablePoints}`,
      );
    }
  }

  if (!shouldRestoreConsumption) return;

  // 累计消费的回滚金额必须与消费流水 amount 同口径（含积分抵扣部分）。
  // 流水本身不冲减：marketing_consumptions 有 amount >= 0 的库级约束，
  // 且它是消费发生时的审计事实；展示侧的退款冲减由退款单据承担
  // （见 computeCustomerConsumptionStats）。
  // 余额退回 + totalSpent/visitCount 回滚 + 等级重算一次原子完成：
  // 回滚用 SQL 侧 GREATEST(col - delta, 0)，并发退款不会互相覆盖成负值；
  // 等级按数据库回滚后的真实 totalSpent 重算，不再用本函数开头读到的旧值绝对赋值。
  // visitCount 与结算时 +1 对称回退——本笔消费既已取消，累计次数必须回滚，
  // 否则会与已回退的 totalSpent 形成账实偏差（次数虚高、等级门槛失真）。
  await applyCustomerMetrics(tx, {
    customerId: customer.id,
    storeId: order.storeId,
    balanceDelta: isBalance ? order.paidAmountFen : 0,
    totalSpentDelta: -consumptionAmountFen,
    visitCountDelta: -1,
    touchLastVisitAt: false,
  });
}
